using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Row = System.Collections.Generic.Dictionary<string, object>;

// Build with src\TrackLookup.cs, System.Net.Http.dll and System.Web.Extensions.dll.
// The handler has no network transport. Every response, including redirects, is scripted.
internal static class TrackLookupTest
{
    const string LrcHost="lrclib.net", MbHost="musicbrainz.org", ArtHost="coverartarchive.org";
    const string Title="测试 & FIX+42?", Singer="Fixture A", Album="Album A";
    const string First="11111111-1111-4111-8111-111111111111", Second="22222222-2222-4222-8222-222222222222";
    const string Png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    static readonly JavaScriptSerializer Json=new JavaScriptSerializer();
    static int checks;
    static void Check(bool ok,string label) {
        if(!ok)throw new Exception(label);
        checks++;
    }

    sealed class Mock : HttpMessageHandler
    {
        readonly Queue<HttpResponseMessage> responses;
        internal readonly List<Uri> Calls=new List<Uri>();
        internal Action OnRequest;
        bool safe=true;
        internal Mock(params HttpResponseMessage[] replies) { responses=new Queue<HttpResponseMessage>(replies); }
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken token) {
            var uri=request.RequestUri;
            Calls.Add(uri);
            safe &= request.Method==HttpMethod.Get && request.Content==null && uri.Scheme=="https" &&
                uri.IsDefaultPort && uri.UserInfo=="" && request.Headers.Authorization==null &&
                !request.Headers.Contains("Cookie") && request.Headers.UserAgent.ToString().Contains("SpeakEasy/");
            var reply=responses.Count>0?responses.Dequeue():null;
            if(OnRequest!=null)OnRequest();
            token.ThrowIfCancellationRequested();
            if(reply==null)throw new HttpRequestException("synthetic offline error");
            return Task.FromResult(reply);
        }
        // Search catches provider exceptions. Check request invariants outside the handler.
        internal void Expect(params string[] hosts) {
            Check(safe && responses.Count==0 && Calls.Select(u=>u.Host).SequenceEqual(hosts),
                "unexpected requests: "+string.Join(", ",Calls));
        }
    }

    static Row Lookup(Mock mock,string artist=Singer,bool cover=true,bool lyrics=true,
                      int seconds=180,string album="",string title=Title,CancellationToken token=default(CancellationToken)) {
        var value=new TrackLookup(mock).Search(title,artist,album,seconds,cover,lyrics,token);
        return (Row)Json.DeserializeObject(Json.Serialize(value));
    }
    static HttpResponseMessage Data(object value) {
        return new HttpResponseMessage { Content=new StringContent(Json.Serialize(value),Encoding.UTF8,"application/json") };
    }
    static HttpResponseMessage Bytes(byte[] bytes) {
        return new HttpResponseMessage { Content=new ByteArrayContent(bytes) };
    }
    sealed class UnboundedResponse : MemoryStream
    {
        internal long Consumed;
        internal UnboundedResponse(byte[] bytes) : base(bytes,false) {}
        public override bool CanSeek { get { return false; } }
        protected override void Dispose(bool disposing) {
            if(CanRead)Consumed=Position;
            base.Dispose(disposing);
        }
    }
    static HttpResponseMessage Redirect(string target) {
        var message=new HttpResponseMessage(HttpStatusCode.Redirect);
        message.Headers.Location=new Uri(target,UriKind.RelativeOrAbsolute);
        return message;
    }
    static object Line(string artist=Singer,double seconds=180,string synced="[00:00.50]TEST_01",string title=Title) {
        return new { trackName=title,artistName=artist,albumName=Album,duration=seconds,
                     syncedLyrics=synced,plainLyrics=" TEST_PLAIN " };
    }
    static object Release(string id=First,string name=Album) { return new { id,title=name }; }
    static Row Recording(string artist=Singer,int ms=180000,string title=Title,object[] releases=null,bool nested=false) {
        object credit=nested?(object)new { artist=new { name=artist } }:new { name=artist };
        return new Row { {"title",title},{"length",ms},{"artist-credit",new[]{credit}},
                         {"releases",releases??new[]{Release()}} };
    }
    static HttpResponseMessage Records(params Row[] rows) { return Data(new { recordings=rows }); }
    static void FullLookup() {
        var mock=new Mock(
            Data(new[]{ Line(seconds:182,synced:"FAR"),Line(title:"测试 fix42") }),
            Records(Recording(nested:true,releases:new[]{Release(Second,"Other"),Release()})),
            Redirect("https://cdn.archive.org/path/cover"),Redirect("../tiny.png"),
            Bytes(Convert.FromBase64String(Png)));
        var row=Lookup(mock,artist:"");
        mock.Expect(LrcHost,MbHost,ArtHost,"cdn.archive.org","cdn.archive.org");
        Check(mock.Calls[0].Query=="?track_name="+Uri.EscapeDataString(Title),"escaped title only");
        Check(Uri.UnescapeDataString(mock.Calls[1].Query).Contains(" AND artist:\""+Singer+"\""),"inferred artist");
        Check(mock.Calls[2].AbsolutePath=="/release/"+First+"/front-250","prefer matching album");
        Check(mock.Calls[4].AbsolutePath=="/tiny.png","relative redirect");
        Check((string)row["artist"]==Singer && (string)row["album"]==Album && !(bool)row["error"],"metadata");
        Check((string)row["lyrics"]=="[00:00.50]TEST_01","closest duration and synced priority");
        Check((string)row["cover"]=="data:image/png;base64,"+Png,"cover data URI");
        Check((string)row["source"]=="LRCLIB · MusicBrainz · Cover Art Archive","attribution");
    }
    static void Selection() {
        var mock=new Mock(Data(new[]{ Line("fixture-a",185,"  ") }));
        var row=Lookup(mock,cover:false,album:"Local");
        mock.Expect(LrcHost);
        Check(mock.Calls[0].Query.EndsWith("&artist_name="+Uri.EscapeDataString(Singer)),"artist query");
        Check((string)row["lyrics"]=="TEST_PLAIN" && (string)row["album"]=="Local","plain fallback, keep album");

        mock=new Mock(Records(Recording(releases:new[]{Release(),Release(Second)})),
            Bytes(Encoding.ASCII.GetBytes("<html>TEST</html>")),Bytes(Convert.FromBase64String(Png)));
        row=Lookup(mock,lyrics:false);
        mock.Expect(MbHost,ArtHost,ArtHost);
        Check(mock.Calls[2].AbsolutePath.Contains(Second) && (string)row["lyrics"]=="" &&
            (string)row["cover"]=="data:image/png;base64,"+Png,"reject HTML and try next release");

        mock=new Mock(Data(new[]{Line(seconds:178)}));
        row=Lookup(mock,artist:"",cover:false,lyrics:false);
        mock.Expect(LrcHost);
        Check((string)row["artist"]==Singer && (string)row["lyrics"]=="","artist only, duration boundary");
        mock=new Mock();
        Lookup(mock,cover:false,lyrics:false);
        mock.Expect();
    }
    static void Matching() {
        var mock=new Mock(Data(new[]{Line("Other"),Line(seconds:185.1),Line(title:"Different")}),
            Records(Recording("Other"),Recording(ms:185001),Recording(title:"Different")));
        var row=Lookup(mock);
        mock.Expect(LrcHost,MbHost);
        Check((string)row["source"]=="" && (string)row["cover"]=="" && (string)row["lyrics"]=="",
            "wrong artist, length or title");

        mock=new Mock(Data(new[]{Line(),Line("Other",181)}),Records(Recording(),Recording("Other",179000)));
        row=Lookup(mock,artist:"");
        mock.Expect(LrcHost,MbHost);
        Check((string)row["source"]=="" && (string)row["artist"]=="","ambiguous title");

        mock=new Mock(Data(new[]{Line(seconds:0),Line(seconds:182.1)}),Records(Recording(ms:0),Recording(ms:177999)));
        row=Lookup(mock,artist:"");
        mock.Expect(LrcHost,MbHost);
        Check((string)row["source"]=="","unknown artist requires accurate duration");

        mock=new Mock(Records(Recording(releases:new[]{Release("https://example.invalid/track")})));
        row=Lookup(mock,lyrics:false);
        mock.Expect(MbHost);
        Check((string)row["cover"]=="","invalid release ID");
        mock=new Mock();
        bool rejected=false;
        try { Lookup(mock,title:"...?!"); } catch(InvalidDataException) { rejected=true; }
        mock.Expect();
        Check(rejected,"empty normalized title");
    }
    static void Redirects() {
        var mock=new Mock(Redirect("https://lrclib.net/other"),Redirect("https://musicbrainz.org/other"));
        var row=Lookup(mock);
        mock.Expect(LrcHost,MbHost);
        Check((string)row["source"]=="","metadata redirects");
        foreach(var url in new[]{"http://archive.org/a","https://archive.org:8443/a","https://user@archive.org/a",
                "https://archive.org.invalid/a","https://notarchive.org/a","https://127.0.0.1/a","//example.invalid/a"}) {
            mock=new Mock(Records(Recording()),Redirect(url));
            row=Lookup(mock,lyrics:false);
            mock.Expect(MbHost,ArtHost);
            Check((string)row["cover"]=="","unsafe redirect "+url);
        }
        mock=new Mock(Records(Recording()),Redirect("/loop"),Redirect("/loop"),Redirect("/loop"),Redirect("/loop"));
        row=Lookup(mock,lyrics:false);
        mock.Expect(MbHost,ArtHost,ArtHost,ArtHost,ArtHost);
        Check((string)row["cover"]=="","redirect limit");
    }
    static void LimitsAndErrors() {
        var bytes=new byte[4194305];
        Convert.FromBase64String(Png).CopyTo(bytes,0);
        var mock=new Mock(Data(new[]{Line(synced:new string('x',131073))}),Records(Recording()),Bytes(bytes));
        var row=Lookup(mock);
        mock.Expect(LrcHost,MbHost,ArtHost);
        Check((string)row["lyrics"]=="" && (string)row["cover"]=="","oversize lyrics and cover");

        var payload=new byte[5*1024*1024];
        var metadata=new UnboundedResponse(payload);
        var art=new UnboundedResponse(payload);
        mock=new Mock(new HttpResponseMessage { Content=new StreamContent(metadata) },Records(Recording()),
            new HttpResponseMessage { Content=new StreamContent(art) });
        row=Lookup(mock);
        mock.Expect(LrcHost,MbHost,ArtHost);
        Check(metadata.Consumed>0 && metadata.Consumed<3*1024*1024 && art.Consumed>0 && art.Consumed<payload.Length,
            "stop reading unknown-length responses at metadata and cover limits");
        Check((string)row["cover"]=="" && (string)row["lyrics"]=="","no truncated responses");

        mock=new Mock(Records(Recording(releases:new[]{Release(),Release(Second)})),
            new HttpResponseMessage(HttpStatusCode.NotFound),Bytes(Convert.FromBase64String(Png)));
        row=Lookup(mock,lyrics:false);
        mock.Expect(MbHost,ArtHost,ArtHost);
        Check(!(bool)row["error"] && (string)row["cover"]!="","missing cover falls back to second release");

        foreach(int code in new[]{408,429,500,503}) {
            mock=new Mock(new HttpResponseMessage((HttpStatusCode)code));
            row=Lookup(mock,cover:false);
            mock.Expect(LrcHost);
            Check((bool)row["error"] && (string)row["source"]=="","provider error "+code);
        }
        var busy=new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
        busy.Headers.RetryAfter=new System.Net.Http.Headers.RetryConditionHeaderValue(TimeSpan.FromSeconds(1));
        mock=new Mock(busy,Records(Recording()),Bytes(Convert.FromBase64String(Png)));
        row=Lookup(mock,lyrics:false);
        mock.Expect(MbHost,MbHost,ArtHost);
        Check(!(bool)row["error"] && (string)row["cover"]!="","temporary busy response respects Retry-After");

        mock=new Mock(Bytes(Encoding.UTF8.GetBytes("{invalid")),Records(Recording()),Bytes(Convert.FromBase64String(Png)));
        row=Lookup(mock);
        mock.Expect(LrcHost,MbHost,ArtHost);
        Check((bool)row["error"] && (string)row["cover"]!="" && (string)row["lyrics"]=="","malformed provider JSON");

        mock=new Mock(null,null);
        row=Lookup(mock,album:"Local");
        mock.Expect(LrcHost,MbHost);
        Check((bool)row["error"] && (string)row["artist"]==Singer && (string)row["album"]=="Local" &&
            !Json.Serialize(row).Contains("synthetic offline error"),"offline, preserve tags, hide diagnostics");
        mock=new Mock(Data(new[]{Line()}),Records(Recording()),null);
        row=Lookup(mock);
        mock.Expect(LrcHost,MbHost,ArtHost);
        Check((bool)row["error"] && (string)row["lyrics"]!="" && (string)row["cover"]=="","partial result");

        using(var cancel=new CancellationTokenSource()) {
            mock=new Mock((HttpResponseMessage)null) { OnRequest=cancel.Cancel };
            bool canceled=false;
            try { Lookup(mock,token:cancel.Token); } catch(OperationCanceledException) { canceled=true; }
            mock.Expect(LrcHost);
            Check(canceled,"caller cancellation stops lookup");
        }
    }
    public static int Main() {
        try {
            FullLookup(); Selection(); Matching(); Redirects(); LimitsAndErrors();
            Console.WriteLine("TrackLookup: {0} offline checks passed.",checks);
            return 0;
        } catch(Exception ex) { Console.Error.WriteLine(ex); return 1; }
    }
}
