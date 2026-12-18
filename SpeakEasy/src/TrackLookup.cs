using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Opt-in metadata lookups. Never follow a tag, a client-supplied URL or an arbitrary redirect.
internal sealed class TrackLookup
{
    readonly HttpClient client;
    readonly object rateGate=new object();
    DateTime nextSearch=DateTime.MinValue;
    internal TrackLookup(HttpMessageHandler handler=null) {
        client=new HttpClient(handler??new HttpClientHandler {
            AllowAutoRedirect=false,UseCookies=false,
            AutomaticDecompression=DecompressionMethods.GZip|DecompressionMethods.Deflate
        });
        client.DefaultRequestHeaders.UserAgent.ParseAdd("SpeakEasy/1.4.0 (https://github.com/Yakelinna)");
    }
    internal static string Image(byte[] b) {
        if(b==null||b.Length<12||b.Length>4194304)return "";
        string type=b[0]==255&&b[1]==216&&b[2]==255?"jpeg":
            b[0]==137&&Encoding.ASCII.GetString(b,1,3)=="PNG"&&b[4]==13&&b[5]==10&&b[6]==26&&b[7]==10?"png":
            Encoding.ASCII.GetString(b,0,4)=="RIFF"&&Encoding.ASCII.GetString(b,8,4)=="WEBP"?"webp":"";
        return type.Length==0?"":"data:image/"+type+";base64,"+Convert.ToBase64String(b);
    }
    async Task<byte[]> Download(string url,bool cover,CancellationToken token) {
        Uri uri=new Uri(url);
        int limit=cover?4194304:2097152;
        using(var timeout=CancellationTokenSource.CreateLinkedTokenSource(token)) {
            timeout.CancelAfter(5500);
            for(int n=0;n<4;n++) {
                if(uri.Scheme!="https"||!uri.IsDefaultPort||uri.UserInfo!=""||
                   (cover ? (uri.Host!="coverartarchive.org"&&uri.Host!="archive.org"&&
                       !uri.Host.EndsWith(".archive.org",StringComparison.OrdinalIgnoreCase)):
                       (uri.Host!="musicbrainz.org"&&uri.Host!="lrclib.net")))return null;
                using(var r=await client.GetAsync(uri,HttpCompletionOption.ResponseHeadersRead,timeout.Token).ConfigureAwait(false)) {
                    if(n==0 && uri.Host=="musicbrainz.org" && r.StatusCode==HttpStatusCode.ServiceUnavailable &&
                       r.Headers.RetryAfter!=null && r.Headers.RetryAfter.Delta.HasValue &&
                       r.Headers.RetryAfter.Delta.Value<=TimeSpan.FromSeconds(2)) {
                        await Task.Delay(r.Headers.RetryAfter.Delta.Value,timeout.Token).ConfigureAwait(false);
                        Throttle(timeout.Token);continue;
                    }
                    if(cover&&(int)r.StatusCode>=300&&(int)r.StatusCode<400&&r.Headers.Location!=null) {
                        uri=new Uri(uri,r.Headers.Location);continue;
                    }
                    if((int)r.StatusCode>=500||(int)r.StatusCode==429||(int)r.StatusCode==408)throw new HttpRequestException();
                    if(!r.IsSuccessStatusCode || r.Content.Headers.ContentLength>limit)return null;
                    using(var stop=timeout.Token.Register(r.Dispose))
                    using(var stream=await r.Content.ReadAsStreamAsync().ConfigureAwait(false))
                    using(var buf=new MemoryStream()) {
                        var block=new byte[16384];int count;
                        while((count=await stream.ReadAsync(block,0,block.Length,timeout.Token).ConfigureAwait(false))>0) {
                            if(buf.Length+count>limit)return null;
                            buf.Write(block,0,count);
                        }
                        return buf.ToArray();
                    }
                }
            }
        }
        return null;
    }
    object Json(string url,CancellationToken token) {
        byte[] data=Download(url,false,token).GetAwaiter().GetResult();
        return data==null?null:new JavaScriptSerializer {MaxJsonLength=2097152,RecursionLimit=24}
            .DeserializeObject(Encoding.UTF8.GetString(data));
    }
    static object Get(object data,string key) {
        var dict=data as Dictionary<string,object>;
        object value;
        return dict!=null && dict.TryGetValue(key,out value)?value:null;
    }
    static string Field(object data,string key) {return (Get(data,key) as string??"").Trim();}
    static object[] Rows(object data) {return data as object[]??new object[0];}
    static double Number(object item) {
        double result;
        return double.TryParse(Convert.ToString(item,CultureInfo.InvariantCulture),NumberStyles.Float,
            CultureInfo.InvariantCulture,out result)?result:0;
    }
    static string Clean(string s) {
        return new string(s.Normalize().ToLowerInvariant().Where(char.IsLetterOrDigit).ToArray());
    }
    static string Term(string s) {return "\""+s.Replace("\\","\\\\").Replace("\"","\\\"")+"\"";}
    static bool Match(string title,string artist,int seconds,string song,string singer,double duration) {
        if(Clean(title)!=Clean(song)||singer.Length==0||singer.Length>160)return false;
        if(artist.Length>0&&Clean(artist)!=Clean(singer))return false;
        return duration>0&&seconds>0 ? Math.Abs(seconds-duration)<=(artist.Length>0?5:2) : artist.Length>0;
    }
    // A title alone is often ambiguous. Reject equally plausible artists rather than guessing.
    static object Best(IEnumerable<object> options,Func<object,string> artist,Func<object,double> duration,int seconds) {
        var choices=options.OrderBy(r=>Math.Abs(duration(r)-seconds)).ToArray();
        return choices.Select(o=>Clean(artist(o))).Distinct().Count()==1?choices[0]:null;
    }
    static string Credit(object recording) {
        var first=Rows(Get(recording,"artist-credit")).FirstOrDefault();
        var name=Field(first,"name");
        return name.Length>0?name:Field(Get(first,"artist"),"name");
    }
    void Throttle(CancellationToken token) {
        lock(rateGate) {
            int ms=(int)Math.Ceiling(Math.Max(0,(nextSearch-DateTime.UtcNow).TotalMilliseconds));
            if(ms>0)token.WaitHandle.WaitOne(ms);
            token.ThrowIfCancellationRequested();
            nextSearch=DateTime.UtcNow.AddMilliseconds(1100);
        }
    }
    internal object Search(string title,string artist,string album,int seconds,bool cover,bool lyrics,CancellationToken token) {
        string art="",text="",source="";
        bool error=false;
        if(Clean(title).Length==0)throw new InvalidDataException("请先检查歌曲名。");
        if(lyrics||artist=="")try {
            var url="https://lrclib.net/api/search?track_name="+Uri.EscapeDataString(title)+
                (artist==""?"":"&artist_name="+Uri.EscapeDataString(artist));
            var rows=Rows(Json(url,token)).Where(r=>Match(title,artist,seconds,Field(r,"trackName"),
                Field(r,"artistName"),Number(Get(r,"duration"))));
            var best=Best(rows,r=>Field(r,"artistName"),r=>Number(Get(r,"duration")),seconds);
            if(best!=null) {
                artist=Field(best,"artistName");
                if(album=="")album=Field(best,"albumName");
                if(lyrics) {
                    text=Field(best,"syncedLyrics");
                    if(text=="")text=Field(best,"plainLyrics");
                    if(text.Length>131072)text="";
                }
                source="LRCLIB";
            }
        }catch(Exception){error=true;}
        token.ThrowIfCancellationRequested();
        if(cover||artist=="")try {
            string query="recording:"+Term(title)+(artist==""?"":" AND artist:"+Term(artist));
            Throttle(token);
            object info=Json("https://musicbrainz.org/ws/2/recording?query="+Uri.EscapeDataString(query)+"&fmt=json&limit=8",token);
            var rows=Rows(Get(info,"recordings")).Where(r=>Match(title,artist,seconds,Field(r,"title"),Credit(r),
                Number(Get(r,"length"))/1000));
            var best=Best(rows,Credit,r=>Number(Get(r,"length"))/1000,seconds);
            if(best!=null) {
                artist=Credit(best);
                source+=(source==""?"":" · ")+"MusicBrainz";
                var releases=Rows(Get(best,"releases")).OrderByDescending(r=>Clean(Field(r,"title"))==Clean(album));
                foreach(var r in releases.Take(2)) {
                    Guid uuid;
                    if(!Guid.TryParseExact(Field(r,"id"),"D",out uuid))continue;
                    if(album=="")album=Field(r,"title");
                    if(!cover)break;
                    art=Image(Download("https://coverartarchive.org/release/"+uuid+"/front-250",true,token).GetAwaiter().GetResult());
                    if(art!=""){source+=" · Cover Art Archive";break;}
                }
            }
        }catch(Exception){error=true;}
        token.ThrowIfCancellationRequested();
        return new {artist,album=album.Length<=160?album:"",cover=art,lyrics=text,source,error};
    }
}
