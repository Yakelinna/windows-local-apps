using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

// Browser requests can name opaque IDs, never a path. Only the native picker adds roots.
internal sealed class MusicLibrary
{
    internal const int MaxSize=128*1024*1024;
    const int Limit=8000, SettingsLimit=4*1024*1024;
    const FileAttributes Ignore=FileAttributes.System|FileAttributes.Hidden|FileAttributes.ReparsePoint;
    static readonly HashSet<string> Audio=new HashSet<string>(
        new[]{".mp3",".m4a",".flac",".wav",".ogg",".opus",".aac",".webm"},StringComparer.OrdinalIgnoreCase);
    static readonly HashSet<string> Images=new HashSet<string>(
        new[]{".jpg",".jpeg",".png",".webp"},StringComparer.OrdinalIgnoreCase);
    sealed class Playlist {
        public string id {get;set;}
        public string name {get;set;}
        public List<string> songs=new List<string>();
    }
    sealed class Settings {
        public bool online {get;set;}
        public List<string> folders=new List<string>();
        public List<Playlist> lists=new List<Playlist>();
    }
    sealed class Entry {
        internal string path,folder,title,artist,album,composer;
        internal long size,stamp;
        internal bool embedded,cover;
    }
    readonly object gate=new object();
    readonly string config;
    readonly Func<string> picker;
    readonly TrackLookup lookup;
    readonly JavaScriptSerializer json=new JavaScriptSerializer {MaxJsonLength=SettingsLimit,RecursionLimit=8};
    Dictionary<string,Entry> catalog=new Dictionary<string,Entry>();
    readonly HashSet<string> missing=new HashSet<string>();
    int skipped, picking;
    string revision;
    internal MusicLibrary(string location,Func<string> pick,TrackLookup online) {
        config=Path.Combine(location,"music-library.json");
        picker=pick;
        lookup=online;
    }
    static void Check(bool ok,string message) {
        if(!ok)throw new InvalidDataException(message);
    }
    static string Id(string path) {
        using(var sha=SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(path.ToUpperInvariant())),0,16).Replace("-","").ToLowerInvariant();
    }
    static string Field(Dictionary<string,string> args,string name) {
        string s;
        return args.TryGetValue(name,out s)?(s??"").Trim():"";
    }
    static bool SafeDir(string path) {
        try {
            var dir=new DirectoryInfo(path);
            return path.Length>2 && path[1]==':' && Path.IsPathRooted(path) && dir.Parent!=null &&
                Journal.DirectoryReady(dir,false);
        }catch(Exception){return false;}
    }
    static bool Regular(FileInfo f,long limit) {
        return f.Exists && (f.Attributes&Ignore)==0 && f.Length>0 && f.Length<=limit;
    }
    Settings Read() {
        try {
            if(!Journal.DirectoryReady(new FileInfo(config).Directory,false) || !File.Exists(config))return new Settings();
            if(!Regular(new FileInfo(config),SettingsLimit))throw new IOException();
            var p=json.Deserialize<Settings>(File.ReadAllText(config));
            if(p==null || p.folders==null || p.lists==null || p.folders.Any(string.IsNullOrEmpty) ||
                p.lists.Any(l=>l==null||l.songs==null||string.IsNullOrEmpty(l.id)||string.IsNullOrEmpty(l.name)))throw new IOException();
            return p;
        } catch(Exception){throw new InvalidDataException("曲库配置无法读取，已保留原文件。请检查本机的 music-library.json。");}
    }
    void Save(Settings p) {
        string temp=Path.Combine(Path.GetDirectoryName(config),Guid.NewGuid().ToString("N")+".tmp");
        try {
            var data=Encoding.UTF8.GetBytes(json.Serialize(p));
            Check(data.Length<=SettingsLimit,"歌单容量已达上限。");
            Journal.DirectoryReady(new FileInfo(config).Directory,true);
            using(var output=new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
                output.Write(data,0,data.Length);output.Flush(true);
            }
            if(File.Exists(config))File.Replace(temp,config,null);
            else File.Move(temp,config);
        } finally {try {File.Delete(temp);}catch(Exception){}}
    }
    static string Label(string text) {
        text=(text??"").Trim();
        return text.Length>160?text.Substring(0,160):text;
    }
    // Common local naming when the file has no tags.
    static Entry Describe(string name,TrackTags tags) {
        string title=Label(tags.title),artist=Label(tags.artist),album=Label(tags.album);
        int i=name.IndexOf(" - ",StringComparison.Ordinal);
        if(i>0 && i+3<name.Length) {
            if(artist.Length==0)artist=Label(name.Substring(0,i));
            name=name.Substring(i+3);
        }
        return new Entry {title=title.Length>0?title:Label(name),artist=artist,album=album,composer=Label(tags.composer),embedded=tags.hasCover};
    }
    static string Picture(string path) {
        string dir=Path.GetDirectoryName(path);
        foreach(string basename in new[]{Path.GetFileNameWithoutExtension(path),"cover","folder"})
        foreach(string ext in new[]{".jpg",".png",".jpeg",".webp"}) {
            string file=Path.Combine(dir,basename+ext);
            if(Regular(new FileInfo(file),4194304))return file;
        }
        return null;
    }
    static string LocalCover(string path) {
        try {
            string file=Picture(path);
            return file==null?"":TrackLookup.Image(File.ReadAllBytes(file));
        }catch(Exception){return "";}
    }
    static string Lyrics(string path) {
        try {
            var f=new FileInfo(Path.ChangeExtension(path,".lrc"));
            if(!Regular(f,524288))return "";
            string text;
            try {text=File.ReadAllText(f.FullName,new UTF8Encoding(false,true));}
            catch(DecoderFallbackException) {text=File.ReadAllText(f.FullName,Encoding.GetEncoding(54936));}
            if(text.Length<=131072)return text.Trim();
        } catch(Exception){}
        return "";
    }
    void Scan(Settings p) {
        var fresh=new Dictionary<string,Entry>();
        missing.Clear();skipped=0;
        int budget=80000;
        foreach(string root in p.folders) {
            if(!SafeDir(root)){missing.Add(root);continue;}
            var dirs=new Stack<DirectoryInfo>();
            dirs.Push(new DirectoryInfo(root));
            string folder=Id(root);
            while(dirs.Count!=0 && budget>0) {
                var dir=dirs.Pop();
                var pictures=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var tracks=new List<Entry>();
                try {
                    if(!SafeDir(dir.FullName)){skipped++;continue;}
                    foreach(var f in dir.EnumerateFileSystemInfos()) {
                        if(--budget<=0){skipped++;break;}
                        try {
                            if((f.Attributes&Ignore)!=0)continue;
                            if(f is DirectoryInfo){dirs.Push((DirectoryInfo)f);continue;}
                            if(Images.Contains(f.Extension)&&Regular((FileInfo)f,4194304)){
                                pictures.Add(Path.GetFileNameWithoutExtension(f.Name));continue;
                            }
                            if(!Audio.Contains(f.Extension))continue;
                            if(fresh.Count>=Limit||!Regular((FileInfo)f,MaxSize)){skipped++;continue;}
                            string key=Id(f.FullName);
                            if(fresh.ContainsKey(key))continue;
                            long stamp=f.LastWriteTimeUtc.Ticks, size=((FileInfo)f).Length;
                            Entry row;
                            if(!catalog.TryGetValue(key,out row)||row.stamp!=stamp||row.size!=size) {
                                row=Describe(Path.GetFileNameWithoutExtension(f.Name),TrackTags.Read(f.FullName,false));
                                row.stamp=stamp;row.size=size;row.path=f.FullName;
                            }
                            row.folder=folder;
                            tracks.Add(row);
                            fresh[key]=row;
                        }catch(Exception){skipped++;}
                    }
                }catch(Exception){skipped++;if(dir.FullName==root)missing.Add(root);}
                bool albumCover=pictures.Contains("cover")||pictures.Contains("folder");
                foreach(var row in tracks)
                    row.cover=row.embedded||albumCover||pictures.Contains(Path.GetFileNameWithoutExtension(row.path));
            }
        }
        catalog=fresh;
        revision=string.Join("|",p.folders);
    }
    Entry Find(string id) {
        Entry e;
        Check(catalog.TryGetValue(id,out e)&&SafeDir(Path.GetDirectoryName(e.path))&&Regular(new FileInfo(e.path),MaxSize),
              "歌曲已移走或不可用，请刷新曲库。");
        return e;
    }
    internal byte[] Bytes(string id) {
        lock(gate) {
            try {
                if(string.Join("|",Read().folders)!=revision)throw new IOException();
                var e=Find(id);
                return File.ReadAllBytes(e.path);
            } catch(Exception){throw new InvalidDataException("歌曲无法读取，请检查文件并刷新曲库。");}
        }
    }
    internal object Handle(Dictionary<string,string> args,CancellationToken token) {
        string action=Field(args,"action"),id=Field(args,"id"),song=Field(args,"song"),name=Field(args,"name");
        string chosen=null;
        if(action=="pick") {
            Check(Interlocked.Exchange(ref picking,1)==0,"请先完成已打开的文件夹选择。");
            try {chosen=picker();}
            catch(Exception){throw new InvalidDataException("无法打开文件夹选择窗口。");}
            finally {Interlocked.Exchange(ref picking,0);}
        }
        if(action=="lookup") {
            lock(gate)Check((Field(args,"once")=="yes"||Read().online) && lookup!=null,"联网补全已关闭。");
            int seconds;
            Check(int.TryParse(Field(args,"seconds"),out seconds)&&seconds>=0&&seconds<=601,"时长无效。");
            return lookup.Search(Label(Field(args,"title")),Label(Field(args,"artist")),Label(Field(args,"album")),
                seconds,Field(args,"cover")=="yes",Field(args,"lyrics")=="yes",token);
        }
        lock(gate)try {
            var p=Read();
            if(action=="settings")return new {p.online};
            if(action=="auto") {
                p.online=Field(args,"enabled")=="yes";
                Save(p);return new {p.online};
            }
            bool rescan=action=="list"||revision!=string.Join("|",p.folders);
            bool dirty=false;
            switch(action) {
                case "pick":
                    if(string.IsNullOrEmpty(chosen))return new {cancelled=true};
                    chosen=new DirectoryInfo(chosen).FullName.TrimEnd('\\');
                    Check(SafeDir(chosen),"请选择普通的本机音乐文件夹，不能添加根目录或链接目录。");
                    if(!p.folders.Contains(chosen,StringComparer.OrdinalIgnoreCase)) {
                        Check(p.folders.Count<32,"最多添加 32 个文件夹。");
                        p.folders.Add(chosen);dirty=true;
                    }
                    rescan=true;
                    break;
                case "removeFolder":
                    dirty=p.folders.RemoveAll(path=>Id(path)==id)>0;
                    rescan=true;break;
                case "list": break;
                case "info":
                case "cover": {
                    if(rescan)Scan(p);
                    var e=Find(song);
                    string cover=LocalCover(e.path);
                    if(action=="cover" && cover.Length>0)return new {cover};
                    var tags=TrackTags.Read(e.path,true);
                    if(cover.Length==0)cover=tags.cover;
                    if(action=="cover")return new {cover};
                    string lyrics=Lyrics(e.path);
                    return new {e.title,e.artist,e.album,e.composer,cover,lyrics=lyrics.Length>0?lyrics:tags.lyrics};
                }
                default:
                    var list=p.lists.FirstOrDefault(l=>l.id==id);
                    if(action=="create"||action=="rename") {
                        Check(name.Length>=1&&name.Length<=40&&!name.Any(char.IsControl),"歌单名称须为 1 至 40 个字符。");
                        Check(!p.lists.Any(l=>(action=="create"||l!=list)&&string.Equals(l.name,name,StringComparison.OrdinalIgnoreCase)),
                            "已有同名歌单，请换个名字。");
                    }
                    if(action=="create") {
                        Check(p.lists.Count<256,"歌单数量已达上限。");
                        p.lists.Add(new Playlist {id=Guid.NewGuid().ToString("N"),name=name});
                    } else {
                        Check(list!=null,"没有找到歌单，请刷新曲库。");
                        if(action=="rename")list.name=name;
                        else if(action=="delete")p.lists.Remove(list);
                        else if(action=="remove")list.songs.Remove(song);
                        else if(action=="add") {
                            if(rescan){Scan(p);rescan=false;}
                            Find(song);
                            if(!list.songs.Contains(song))list.songs.Add(song);
                        } else throw new InvalidDataException("曲库操作无效。");
                    }
                    dirty=true;break;
            }
            if(dirty)Save(p);
            if(rescan)Scan(p);
            return new {
                folders=p.folders.Select(path=>new {id=Id(path),name=Path.GetFileName(path),missing=missing.Contains(path)}).ToArray(),
                songs=catalog.Select(kv=>new {id=kv.Key,kv.Value.title,kv.Value.artist,kv.Value.album,kv.Value.composer,
                    version=kv.Value.stamp.ToString(),file=Path.GetFileName(kv.Value.path),kv.Value.folder,kv.Value.cover}).ToArray(),
                lists=p.lists.Select(l=>new {l.id,l.name,songs=l.songs.Where(catalog.ContainsKey).ToArray()}).ToArray(),
                skipped,p.online
            };
        }catch(InvalidDataException){throw;}
        catch(Exception){throw new InvalidDataException("无法读写曲库，请检查文件夹与本机存储空间。");}
    }
}
