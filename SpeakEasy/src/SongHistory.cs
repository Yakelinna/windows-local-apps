using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

// Song fingerprints and numbers only. No file names, audio, transcripts or Codex actions.
internal sealed class SongHistory
{
    readonly string root;
    readonly object gate=new object();
    internal SongHistory(string history) { root=Path.Combine(history,"歌唱"); }

    static int Read(Dictionary<string,string> args,string key,int min,int max)
    {
        string s; int n;
        if(!args.TryGetValue(key,out s)||!Int32.TryParse(s,NumberStyles.Integer,CultureInfo.InvariantCulture,out n)||n<min||n>max)
            throw new InvalidDataException("演唱数据超出范围。");
        return n;
    }

    internal object Handle(Dictionary<string,string> args)
    {
        string hash,action;
        if(!args.TryGetValue("song",out hash)||!Regex.IsMatch(hash??"", @"\A[0-9a-f]{64}\z")||
           !args.TryGetValue("action",out action)||(action!="list" && action!="save"))
            throw new InvalidDataException("歌曲标识无效。");
        bool save=action=="save";
        // Keep nested profiles below the .NET Framework path limit. A 96-bit
        // prefix is ample for grouping the personal library on this computer.
        string path=Path.Combine(root,hash.Substring(0,24));
        lock(gate) {
            try {
                var items=new List<object>();
                var json=new JavaScriptSerializer { MaxJsonLength=2048, RecursionLimit=3 };
                if(!Journal.DirectoryReady(new DirectoryInfo(path),save))return new {items};
                if(save){
                    Guid id; string raw;
                    if(!args.TryGetValue("id",out raw)||!Guid.TryParseExact(raw,"D",out id))
                        throw new InvalidDataException("请重新分析这段演唱。");
                    int start=Read(args,"start",0,600000);
                    var row=new {
                        date=DateTime.UtcNow.ToString("o"), start, end=Read(args,"end",start+1,600500),
                        shift=Read(args,"shift",-60,60), matched=Read(args,"matched",1,600500),
                        median=Read(args,"median",0,12700), bias=Read(args,"bias",-12700,12700),
                        inTune=Read(args,"inTune",0,100), coverage=Read(args,"coverage",0,100)
                    };
                    string dest=Path.Combine(path,id.ToString("N").Substring(0,24)+".json");
                    if(!File.Exists(dest)){
                        string tmp=Path.Combine(path,Guid.NewGuid().ToString("N").Substring(0,24)+".tmp");
                        using(var stream=new FileStream(tmp,FileMode.CreateNew,FileAccess.Write,FileShare.None))
                        using(var writer=new StreamWriter(stream,new UTF8Encoding(false)))writer.Write(json.Serialize(row));
                        try { File.Move(tmp,dest); }
                        finally { if(File.Exists(tmp))File.Delete(tmp); }
                    }
                }
                foreach(var file in new DirectoryInfo(path).EnumerateFiles("*.json")
                        .Where(f=>Regex.IsMatch(f.Name,@"\A[0-9a-f]{24}\.json\z") &&
                            (f.Attributes&FileAttributes.ReparsePoint)==0 && f.Length<=2048)
                        .OrderByDescending(f=>f.LastWriteTimeUtc).Take(80)) {
                    try { items.Add(json.DeserializeObject(File.ReadAllText(file.FullName))); }
                    catch(Exception){ }
                }
                return new {items};
            } catch(InvalidDataException){throw;}
              catch(Exception){throw new InvalidDataException("无法访问歌唱记录，请检查目录权限。");}
        }
    }
}
