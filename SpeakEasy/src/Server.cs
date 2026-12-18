using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

// A short-lived IPv4 loopback HTTP/1.1 server. No file-system routing, cookies, CORS or request logs.
internal sealed class Server : IDisposable
{
    readonly TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
    readonly string secret;
    readonly string origin;
    readonly string environmentKey;
    volatile string enteredKey;
    readonly KeyVault vault;
    readonly Study study;
    internal MusicLibrary Library {get;set;}
    readonly object keyGate = new object();
    volatile bool unreadable;
    volatile bool disposed;
    readonly SemaphoreSlim connections = new SemaphoreSlim(24);
    readonly ConcurrentDictionary<string, CancellationTokenSource> pending =
        new ConcurrentDictionary<string, CancellationTokenSource>();
    readonly Dictionary<string, byte[]> resources = new Dictionary<string, byte[]>();
    long lastVisit;
    public string Address { get { return origin + "/#" + secret; } }
    public bool Expired { get { return !study.Busy && DateTime.UtcNow.Ticks > Interlocked.Read(ref lastVisit); } }
    void Touch(int seconds) { Interlocked.Exchange(ref lastVisit, DateTime.UtcNow.AddSeconds(seconds).Ticks); }

    public Server(string key) : this(key, new Study(AppDomain.CurrentDomain.BaseDirectory),
        new KeyVault(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"SpeakEasy"))) {}

    internal Server(string key, Study records, KeyVault keys)
    {
        study = records;
        vault = keys;
        try { enteredKey=vault.Load(); }
        catch (InvalidDataException) { unreadable=true; }
        byte[] bytes = new byte[32];
        using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
        secret = BitConverter.ToString(bytes).Replace("-", "");
        environmentKey = (key ?? "").Trim();
        Assembly app = Assembly.GetExecutingAssembly();
        foreach (var file in app.GetManifestResourceNames())
        {
            if (!file.StartsWith("web.")) continue;
            using (Stream stream = app.GetManifestResourceStream(file))
            using (var buffer = new MemoryStream()) {
                stream.CopyTo(buffer);
                resources["/" + file.Substring(4)] = buffer.ToArray();
            }
        }
        listener.ExclusiveAddressUse = true;
        listener.Start(32);
        origin = "http://127.0.0.1:" + ((IPEndPoint)listener.LocalEndpoint).Port;
        Touch(120);
        new Thread(Accept) { IsBackground = true }.Start();
    }

    void Accept()
    {
        while (!disposed) {
            try {
                var client = listener.AcceptTcpClient();
                if (!connections.Wait(0)) { client.Close(); continue; }
                ThreadPool.QueueUserWorkItem(delegate {
                    try { Handle(client); }
                    catch (Exception) { /* browser disconnected; never log request contents */ }
                    finally { client.Close(); connections.Release(); }
                });
            }
            catch (SocketException) { if (!disposed) Thread.Sleep(100); }
            catch (ObjectDisposedException) { return; }
        }
    }
    public void Dispose()
    {
        disposed = true;
        listener.Stop();
        enteredKey = null;
        foreach (var task in pending.Values) Cancel(task);
    }

    sealed class LocalError : Exception
    {
        public int Status;
        public LocalError(int status, string msg) : base(msg) { Status = status; }
    }
    static void Check(bool ok, string msg = "本地请求格式不正确。", int status = 400)
    {
        if (!ok) throw new LocalError(status, msg);
    }
    static void Reply(Stream stream, int status, string type, byte[] data)
    {
        string head = "HTTP/1.1 " + status + (status < 400 ? " OK" : " Error") +
            "\r\nConnection: close\r\nContent-Type: " + type +
            "\r\nContent-Length: " + data.Length +
            "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer" +
            "\r\nPermissions-Policy: microphone=(self), camera=(), geolocation=()" +
            "\r\nContent-Security-Policy: default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:" +
            "\r\nCross-Origin-Resource-Policy: same-origin\r\nX-Frame-Options: DENY\r\n\r\n";
        var headers = Encoding.ASCII.GetBytes(head);
        stream.Write(headers, 0, headers.Length);
        stream.Write(data, 0, data.Length);
        stream.Flush();
    }
    static void Json(Stream stream, int status, object data)
    {
        Reply(stream, status, "application/json; charset=utf-8",
              Encoding.UTF8.GetBytes(new JavaScriptSerializer { MaxJsonLength=16*1024*1024 }.Serialize(data)));
    }

    void Handle(TcpClient client)
    {
        client.ReceiveTimeout = 8000;
        client.SendTimeout = 8000;
        var stream = client.GetStream();
        using (var input = new BufferedStream(stream, 16384)) {
            try {
                var bytes = new byte[16384];
                int n = 0;
                for (;;) {
                    Check(n < bytes.Length);
                    int b = input.ReadByte();
                    if (b < 0) return;
                    bytes[n++] = (byte)b;
                    if (n >= 4 && b == 10 && bytes[n-2] == 13 && bytes[n-3] == 10 && bytes[n-4] == 13) break;
                }
                string[] lines = Encoding.ASCII.GetString(bytes, 0, n-4).Split(new[] { "\r\n" }, StringSplitOptions.None);
                string[] req = lines[0].Split(' ');
                Check(req.Length == 3 && req[2] == "HTTP/1.1");
                var h = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                for (int i=1; i<lines.Length; i++) {
                    int p = lines[i].IndexOf(':');
                    Check(p > 0);
                    var name = lines[i].Substring(0, p);
                    Check(!h.ContainsKey(name));
                    h[name] = lines[i].Substring(p+1).Trim();
                }
                string path = req[1] == "/" ? "/index.html" : req[1];
                Check(!h.ContainsKey("Transfer-Encoding"));
                Check("http://" + Field(h, "Host") == origin, "地址无效。", 403);
                if (req[0] == "GET") {
                    byte[] data;
                    Check(resources.TryGetValue(path, out data), "找不到资源。", 404);
                    string type = path.EndsWith(".css") ? "text/css" : path.EndsWith(".js") ? "text/javascript" :
                                  path.EndsWith(".svg") ? "image/svg+xml" : path.EndsWith(".ico") ? "image/x-icon" : "text/html";
                    Reply(stream, 200, path.EndsWith(".ico") ? type : type + "; charset=utf-8", data);
                    return;
                }
                Check(req[0] == "POST" && Field(h,"Origin") == origin && Field(h,"X-Session") == secret,
                    "启动凭证已失效，请从程序重新打开。", 403);
                int size;
                bool wav = path == "/api/review";
                bool journal = path=="/api/journal";
                bool overview=path=="/api/overview";
                bool singing=path=="/api/singing";
                bool tags=path=="/api/file-tags";
                Check(int.TryParse(Field(h, "Content-Length"), out size) && size >= 0 && size <= (wav ? 1344044 : journal ? 4194304 : overview ? 21474352 : singing ? 2884850 : tags ? 16777216 : 65536),
                    "请求大小超出限制。", 413);
                Check(Field(h,"Content-Type") == (wav ? "audio/wav" : (overview || singing || tags) ? "application/octet-stream" : "application/json"));
                var body = new byte[size];
                int read = 0;
                while (read < size) {
                    int count = input.Read(body, read, size - read);
                    if (count <= 0) return;
                    read += count;
                }
                var args = wav || journal || overview || singing || tags ? null : Parse(body);
                if (path != "/api/cancel") Touch(path == "/api/leave" ? 10 : 150);
                if(tags) {
                    using(var file=new MemoryStream(body,false))Json(stream,200,TrackTags.Read(file,true));
                    return;
                }
                if(path=="/api/song-file") {
                    Check(Library!=null);
                    client.SendTimeout=30000;
                    Reply(stream,200,"application/octet-stream",Library.Bytes(Field(args,"song")));
                    return;
                }
                Json(stream, 200, Dispatch(path, args, h, body));
            }
            catch (LocalError ex) { Json(stream, ex.Status, new { error = ex.Message }); }
            catch (InvalidDataException ex) { Json(stream, 400, new { error = ex.Message }); }
            catch (ApiProblem ex) { Json(stream, ex.Status, new { error = ex.Message }); }
            catch (OperationCanceledException) { Json(stream, 504, new { error = "请求已取消或超时，请检查网络连接。" }); }
            catch (IOException) { }
            catch (Exception) { Json(stream, 500, new { error = "本地服务无法处理请求，请重新启动应用。" }); }
        }
    }

    static Dictionary<string,string> Parse(byte[] data)
    {
        try {
            var result = new JavaScriptSerializer { RecursionLimit = 4 }
                .Deserialize<Dictionary<string,string>>(Encoding.UTF8.GetString(data));
            if (result != null) return result;
        } catch (Exception) { }
        throw new LocalError(400, "无效的 JSON。");
    }
    static string Field(Dictionary<string, string> obj, string key)
    {
        string value;
        return obj.TryGetValue(key, out value) ? value ?? "" : "";
    }
    static void Cancel(CancellationTokenSource token)
    {
        try { token.Cancel(); } catch (ObjectDisposedException) { }
    }
    object State()
    {
        return new { key = enteredKey != null ? (vault.Exists ? "stored" : "memory") :
            unreadable ? "broken" : environmentKey.Length > 0 ? "env" : "none" };
    }
    static void ValidateWave(byte[] data, int seconds=28)
    {
        Check(data.Length >= 44 && data.Length % 2 == 0);
        int rate = BitConverter.ToInt32(data,24);
        Check(Encoding.ASCII.GetString(data,0,4) == "RIFF" &&
              Encoding.ASCII.GetString(data,8,8) == "WAVEfmt " && Encoding.ASCII.GetString(data,36,4) == "data" &&
              BitConverter.ToInt32(data,4) == data.Length-8 && BitConverter.ToInt32(data,16) == 16 &&
              BitConverter.ToInt16(data,20) == 1 && BitConverter.ToInt16(data,22) == 1 &&
              rate >= 8000 && rate <= 24000 && BitConverter.ToInt32(data,28) == 2*rate &&
              BitConverter.ToInt16(data,32) == 2 && BitConverter.ToInt16(data,34) == 16 &&
              BitConverter.ToInt32(data,40) == data.Length-44 && data.Length > 44 && data.Length-44 <= rate*seconds*2,
              "只接受应用内生成的单声道 WAV 片段。");
    }

    object Dispatch(string path, Dictionary<string,string> args, Dictionary<string,string> h, byte[] body)
    {
        if (path == "/api/state" || path == "/api/leave") return State();
        if (path == "/api/journal") return study.Handle(body,"save",null);
        if (path == "/api/song-history") return study.Songs.Handle(args);
        if (path == "/api/memory") {
            string action=Field(args,"action");
            if (action=="read") return study.Memory.Read();
            if (action=="forget") return study.Memory.Forget();
            string enabled=Field(args,"enabled");
            Check(action=="save" && (enabled=="yes" || enabled=="no") && args.ContainsKey("note"));
            return study.Memory.Save(enabled=="yes",Field(args,"note"));
        }
        if (path == "/api/study") {
            string action=Field(args,"action");
            Check(action!="save");
            return study.Handle(null,action,Field(args,"id"));
        }
        if (path == "/api/key") {
            string value = Field(args, "key").Trim();
            Check(value.Length == 0 || (value.Length >= 12 && value.Length < 512
                && System.Text.RegularExpressions.Regex.IsMatch(value, @"^[A-Za-z0-9._-]+$")), "密钥格式有误，请检查是否复制完整。");
            lock(keyGate) {
                if(value.Length>0 && Field(args,"remember")=="yes") vault.Save(value);
                else vault.Clear();
                unreadable=false;
                enteredKey = value.Length > 0 ? value : null;
                return State();
            }
        }
        CancellationTokenSource source;
        if (path == "/api/cancel") {
            if (pending.TryGetValue(Field(args, "id"), out source)) Cancel(source);
            return new { ok = true };
        }
        if(path=="/api/library") {
            Check(Library!=null);
            if(Field(args,"action")!="lookup")return Library.Handle(args,CancellationToken.None);
            string taskId=Field(h,"X-Task");
            Guid parsed;
            Check(Guid.TryParseExact(taskId,"D",out parsed));
            using(var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(26))) {
                Check(pending.TryAdd(taskId,timeout),"重复的请求。",409);
                try {return Library.Handle(args,timeout.Token);}
                finally {pending.TryRemove(taskId,out source);}
            }
        }
        Check(path == "/api/live" || path == "/api/review" || path=="/api/overview" || path=="/api/singing", "找不到接口。", 404);
        string key = enteredKey ?? environmentKey;
        Check(key.Length > 0, "请先在设置中填写自己的 OpenAI API Key。", 401);
        string id = Field(h,"X-Task");
        Guid guid;
        Check(Guid.TryParseExact(id, "D", out guid));
        if(path=="/api/overview") {
            Check(body.Length>48);
            int n=BitConverter.ToInt32(body,0);
            Check(n>0 && n<=4194304 && n+48<body.Length);
            var draft=new byte[n];
            var audio=new byte[body.Length-n-4];
            Buffer.BlockCopy(body,4,draft,0,n);
            Buffer.BlockCopy(body,4+n,audio,0,audio.Length);
            ValidateWave(audio,360);
            string style=Field(h,"X-Accent");
            Check(style=="US"||style=="UK");
            return study.Conclude(draft,key,audio,style,Field(h,"X-Sampled")=="yes");
        }
        using (var cts = new CancellationTokenSource(TimeSpan.FromSeconds(path == "/api/live" ? 25 : 65))) {
            Check(pending.TryAdd(id, cts), "重复的请求。", 409);
            try {
                if (path == "/api/live") {
                    string sdp = Field(args, "sdp"), scene = Field(args, "scene"), pace = Field(args,"pace"), voice = Field(args,"voice");
                    Check(sdp.StartsWith("v=0") && sdp.Contains("m=audio") && sdp.Contains("m=application") && scene.Length <= 100,
                        "无法识别 WebRTC 连接信息，请使用最新版 Edge 或 Chrome。");
                    Check(voice == "gleam" || voice == "meridian" || voice == "halo" || voice == "vesper");
                    Check(pace == "slow" || pace == "natural" || pace == "fast");
                    return OpenAI.Live(key, sdp, scene, voice, pace, cts.Token, study.LiveContext()).GetAwaiter().GetResult();
                }
                if (path=="/api/singing") {
                    Check(body.Length>48);
                    int n=BitConverter.ToInt32(body,0);
                    Check(n>=0 && n<=4800 && n<body.Length-48);
                    string evidence=Encoding.UTF8.GetString(body,4,n);
                    Check(evidence.Length<=1200);
                    var clip=new byte[body.Length-4-n];
                    Buffer.BlockCopy(body,4+n,clip,0,clip.Length);
                    try {
                        ValidateWave(clip,60);
                        return OpenAI.Singing(key,clip,evidence,cts.Token).GetAwaiter().GetResult();
                    } finally {Array.Clear(clip,0,clip.Length);Array.Clear(body,0,body.Length);}
                }
                ValidateWave(body);
                string accent = Field(h,"X-Accent"), prior = Uri.UnescapeDataString(Field(h,"X-Goal"));
                Check((accent == "US" || accent == "UK") && prior.Length <= 180);
                return OpenAI.Review(key, body, accent, prior, cts.Token).GetAwaiter().GetResult();
            }
            finally { pending.TryRemove(id, out source); }
        }
    }
}
