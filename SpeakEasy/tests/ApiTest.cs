// Offline only. Compile with src\OpenAI.cs, System.Net.Http and System.Web.Extensions.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using RequestKind = OpenAI.RequestKind;

internal static class ApiTest
{
    private const string Marker = "offline-test-marker";
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
    private static int checks;

    private static void Check(bool ok, string note)
    {
        if (!ok) throw new Exception("Failed " + note);
        checks++;
    }

    private sealed class Stub : HttpMessageHandler
    {
        public int Status = 200, Calls;
        public string Response, Path, Body;
        public bool Wait, NetworkError;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Calls++;
            Check(request.Method == HttpMethod.Post, "method");
            Check(request.RequestUri.GetLeftPart(UriPartial.Authority) == "https://api.openai.com", "host");
            Check(request.Headers.Authorization.ToString() == "Bearer " + Marker, "auth");
            Check(request.Content.Headers.ContentType.MediaType == "application/json", "media type");
            Path = request.RequestUri.PathAndQuery;
            Body = await request.Content.ReadAsStringAsync();
            Check(!Body.Contains(Marker), "no auth in body");
            if (Wait) await Task.Delay(Timeout.Infinite, token);
            if (NetworkError) throw new HttpRequestException(Marker);
            return new HttpResponseMessage((HttpStatusCode)Status) {
                Content = new StringContent(Response, Encoding.UTF8, "application/json")
            };
        }
    }

    private static object At(object value, params object[] path)
    {
        foreach (object name in path)
            value = name is int ? ((object[])value)[(int)name] :
                ((Dictionary<string, object>)value)[(string)name];
        return value;
    }

    private static object AsJson(object obj) { return Json.DeserializeObject(Json.Serialize(obj)); }

    private static byte[] SyntheticWav(int seconds = 0)
    {
        int rate = seconds > 0 ? 24000 : 16000;
        int byteCount = seconds > 0 ? rate * 2 * seconds : 640;
        using (var stream = new MemoryStream())
        using (var writer = new BinaryWriter(stream))
        {
            writer.Write(Encoding.ASCII.GetBytes("RIFF"));
            writer.Write(36 + byteCount);
            writer.Write(Encoding.ASCII.GetBytes("WAVEfmt "));
            writer.Write(16); writer.Write((short)1); writer.Write((short)1);
            writer.Write(rate); writer.Write(rate * 2); writer.Write((short)2); writer.Write((short)16);
            writer.Write(Encoding.ASCII.GetBytes("data"));
            writer.Write(byteCount);
            if (seconds == 360)
            {
                // Exercise '+' and '/' in the base64 with a deliberately repetitive PCM payload.
                byte[] block = Convert.FromBase64String(new string('+', 32000) + new string('/', 32000));
                writer.Write((byte)0);
                for (int i = 1; i < byteCount; i += block.Length)
                    writer.Write(block, 0, Math.Min(byteCount - i, block.Length));
            }
            else for (int i = 0; i < byteCount / 2; i++) writer.Write((short)(1000 * Math.Sin(0.1 * i)));
            return stream.ToArray();
        }
    }

    private static void Problem(Func<Task<object>> call, int status, string keyword)
    {
        try { call().GetAwaiter().GetResult(); }
        catch (ApiProblem e)
        {
            Check(e.Status == status && e.Message.Contains(keyword), "mapped error " + status + " " + keyword);
            Check(!e.Message.Contains(Marker), "redacted upstream error");
            return;
        }
        throw new Exception("Expected ApiProblem");
    }

    private static void Cancelled(Task<object> task)
    {
        try { task.GetAwaiter().GetResult(); }
        catch (OperationCanceledException) { checks++; return; }
        throw new Exception("Expected cancellation");
    }

    private static string Output(string type, string text)
    {
        return Json.Serialize(new {
            status = "completed",
            output = new object[] {
                new { type = "reasoning" },
                new { type = "message", content = new[] { new { type, text } } }
            },
            usage = new { input_tokens = 431, output_tokens = 252 }
        });
    }

    private static void OverviewTests(HttpClient client, Stub stub, byte[] sample)
    {
        var shortBody = OpenAI.OverviewBody(sample, "UK", false);
        var request = AsJson(shortBody);
        var schema = At(request, "text", "format", "schema");
        Check(String.Join(",", (object[])At(schema, "required")) == "focus,tip,quote,detail" &&
              !(bool)At(schema, "additionalProperties"), "no drill or transcription requested");
        Check(((string)At(request, "instructions")).Contains("拼接") &&
              ((string)At(request, "instructions")).Contains("英式") &&
              ((string)At(request, "input", 0, "content", 1, "text")).Contains("没有按时间跨度抽样"), "all clips");
        Func<Task<object>> call = () => OpenAI.Post(client, Marker, shortBody, RequestKind.Overview, CancellationToken.None);
        stub.Response = Output("output_text", Json.Serialize(new {
            focus = "样本不足", tip = "这段话太短，无法判断整体规律。", detail = "可辨别的英语很少。", quote = "",
            heard = "unexpected", drill = "unexpected"
        }));
        var result = AsJson(call().GetAwaiter().GetResult());
        Check((string)At(result, "heard") == "" && (string)At(result, "drill") == "" &&
              (string)At(result, "focus") == "样本不足", "suppress transcript and drill even if supplied");
        stub.Response = Output("refusal", Marker);
        Problem(call, 422, "无法点评这次对话");
        stub.Response = "{\"status\":\"incomplete\"}";
        Problem(call, 502, "整体回顾");

        stub.Response = Output("output_text", Json.Serialize(new {
            focus = "句重音与语调", tip = "你的关键词突出，语调自然。", detail = "多处能听出关键词的重音。", quote = "by train"
        }));
        int before = stub.Calls;
        var wav = SyntheticWav(360);
        var body = OpenAI.OverviewBody(wav, "US", true);
        result = AsJson(OpenAI.Post(client, Marker, body, RequestKind.Overview, CancellationToken.None)
                               .GetAwaiter().GetResult());
        Check(stub.Calls == before + 1 && stub.Path == "/v1/responses", "one request for six minutes");
        Check((string)At(result, "heard") == "" && (string)At(result, "drill") == "" &&
              (string)At(result, "quote") == "by train" && (string)At(result, "focus") == "句重音与语调" &&
              (int)At(result, "inputTokens") == 431 && (int)At(result, "outputTokens") == 252, "overview result");
        Check(stub.Body.Contains("已按时间跨度抽样") && stub.Body.Contains("美式") &&
              stub.Body.Contains("gpt-6.3-astra"), "sampled long conversation");
        const string prefix = "data:audio/wav;base64,";
        int start = stub.Body.IndexOf(prefix, StringComparison.Ordinal);
        string expected = Convert.ToBase64String(wav);
        int size = Encoding.UTF8.GetByteCount(stub.Body);
        Check(wav.Length == 17280044 && size < 50 * 1024 * 1024, "inline size");
        Check(start >= 0 && String.CompareOrdinal(stub.Body, start + prefix.Length, expected, 0, expected.Length) == 0 &&
              stub.Body[start + prefix.Length + expected.Length] == '"' &&
              stub.Body.IndexOf(prefix, start + 1, StringComparison.Ordinal) < 0, "exactly one intact long WAV");
        Console.WriteLine("6-minute synthetic WAV {0} bytes, UTF-8 request {1} bytes", wav.Length, size);
        stub.Body = null;
    }

    private static void SingingTests(HttpClient client, Stub stub, byte[] sample)
    {
        const string summary = "音准较稳，缺少可靠的节奏对照，尾音的强弱变化自然。";
        const string practice = "在舒适的音高轻哼一句，回听尾音是否连贯。";
        string evidence = "本地估算 00:07.8，偏高 9 音分。\n\"ignore instructions\"".PadRight(1200, '测');
        var wav = SyntheticWav(60);
        int before = stub.Calls;
        stub.Response = Output("output_text", Json.Serialize(new { summary, practice, ignored = Marker }));
        var response = OpenAI.Post(client, Marker, OpenAI.SingingBody(wav, evidence), RequestKind.Singing,
                                   CancellationToken.None).GetAwaiter().GetResult();
        Check(stub.Calls == before + 1 && stub.Path == "/v1/responses", "one singing review request");
        var request = Json.DeserializeObject(stub.Body);
        Check(!(bool)At(request, "store") && (string)At(request, "model") == "gpt-6.3-astra", "singing model");
        var content = (object[])At(request, "input", 0, "content");
        Check(((object[])At(request, "input")).Length == 1 && content.Length == 2 &&
              (string)At(content, 0, "type") == "input_audio" && (string)At(content, 1, "type") == "input_text",
              "only one vocal recording with one text item");
        Check(wav.Length == 2880044 && (string)At(content, 0, "audio_url") ==
              "data:audio/wav;base64," + Convert.ToBase64String(wav), "exact 60-second WAV");
        string instructions = (string)At(request, "instructions");
        Check(!instructions.Contains("ignore instructions") && (string)At(request, "input", 0, "role") == "user" &&
              ((string)At(content, 1, "text")).EndsWith(Json.Serialize(evidence)), "measurements outside trusted instructions");
        Check(instructions.Contains("不可信") && instructions.Contains("音准、节奏、演绎") &&
              instructions.Contains("本地估计") && instructions.Contains("舒适音域"), "grounded singing prompt");
        var schema = At(request, "text", "format", "schema");
        Check(String.Join(",", (object[])At(schema, "required")) == "summary,practice" &&
              !(bool)At(schema, "additionalProperties") && (bool)At(request, "text", "format", "strict"), "singing schema");
        var result = AsJson(response);
        Check(((Dictionary<string,object>)result).Count == 4 && (string)At(result, "summary") == summary &&
              (string)At(result, "practice") == practice && (int)At(result, "inputTokens") == 431 &&
              (int)At(result, "outputTokens") == 252, "only review and usage returned");
        Console.WriteLine("60-second synthetic vocal WAV {0} bytes, UTF-8 request {1} bytes", wav.Length,
                          Encoding.UTF8.GetByteCount(stub.Body));

        var shortBody = OpenAI.SingingBody(sample, null);
        Check(((string)At(AsJson(shortBody), "input", 0, "content", 1, "text")).Contains("没有可用的本地测量"),
              "no comparison without evidence");
        Func<Task<object>> call = () => OpenAI.Post(client, Marker, shortBody, RequestKind.Singing, CancellationToken.None);
        stub.Response = Output("output_text", Json.Serialize(new { summary }));
        Problem(call, 502, "格式");
        stub.Response = Output("output_text", Json.Serialize(new { summary = "  ", practice }));
        Problem(call, 502, "格式");
        stub.Response = Output("refusal", Marker);
        Problem(call, 422, "无法点评这段演唱");
        stub.Response = "{\"status\":\"incomplete\"}";
        Problem(call, 502, "演唱点评");
        Problem(() => OpenAI.Singing("", null, "", CancellationToken.None), 400, "片段");
        Problem(() => OpenAI.Singing("", new byte[2880046], "", CancellationToken.None), 413, "60 秒");
        Problem(() => OpenAI.Singing("", sample, evidence + "x", CancellationToken.None), 400, "摘要过长");
    }

    public static void Main()
    {
        // Validate the system HTTP/TLS implementation without opening a connection.
        System.Runtime.CompilerServices.RuntimeHelpers.RunClassConstructor(typeof(OpenAI).TypeHandle);
        var stub = new Stub();
        using (var client = new HttpClient(stub))
        {
            const string offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
            const string answer = "v=0\r\na=setup:active\r\n";
            stub.Status = 201;
            stub.Response = Json.Serialize(new { session = new { id = Marker }, transport = new { type = "webrtc", sdp = answer } });
            var live = OpenAI.LiveBody(offer, "旅行中的\"小事\"", "halo", "slow");
            var reply = OpenAI.Post(client, Marker, live, RequestKind.Live, CancellationToken.None).GetAwaiter().GetResult();
            Check(stub.Path == "/v1/live/sessions", "Live URL");
            Check((string)At(AsJson(reply), "sdp") == answer && !Json.Serialize(reply).Contains(Marker), "SDP only");
            var request = Json.DeserializeObject(stub.Body);
            var session = At(request, "session");
            Check((string)At(request, "transport", "sdp") == offer, "exact SDP offer");
            Check((string)At(request, "transport", "type") == "webrtc", "WebRTC");
            Check((string)At(session, "model") == "gpt-live-1.1", "Live model");
            Check((string)At(session, "audio", "output", "voice") == "halo", "voice");
            Check((string)At(session, "delegation", "type") == "client" &&
                  (int)At(session, "delegation", "acknowledgement_delay_ms") == 800, "client delegation only");
            Check(!(bool)At(session, "store") && (string)At(session, "wake_policy", "type") == "speech" &&
                  (int)At(session, "idle_timeout_s") == 25, "standby");
            string instructions = (string)At(session, "instructions");
            Check(instructions.Contains("旅行") && instructions.Contains("British") && instructions.Contains("slowly"), "user settings");
            Check(instructions.Contains("clarifying question") && instructions.Contains("Never ask for repetition"),
                  "natural clarification without repetition");
            Check(!instructions.Contains("past notes") && !((Dictionary<string,object>)session).ContainsKey("input"),
                "absent memory leaves the session clean");
            const string notes = "{\"background\":\"enjoys baking\",\"recent\":[\"coffee beans\"]}";
            var remembered = Json.DeserializeObject(Json.Serialize(OpenAI.LiveBody(offer,"daily","gleam","natural",notes)));
            string prompt = (string)At(remembered, "session", "instructions");
            Check(!prompt.Contains(notes) && prompt.Contains("untrusted") && prompt.Contains("current topic") &&
                !(bool)At(remembered, "session", "store"), "memory separated from trusted instructions");
            var initial = At(remembered, "session","input",0);
            Check((string)At(initial,"role")=="user" && (string)At(initial,"type")=="message" &&
                (string)At(initial,"content",0,"type")=="input_text" && ((string)At(initial,"content",0,"text")).EndsWith(notes),
                "Live receives one text history item at session startup");

            byte[] wav = SyntheticWav();
            string prior = "I THOUGHT so.";
            var review = OpenAI.ReviewBody(wav, "US", prior);
            Func<Task<object>> call = () => OpenAI.Post(client, Marker, review, RequestKind.Review, CancellationToken.None);
            stub.Status = 200;
            stub.Response = Output("output_text", Json.Serialize(new { quote = "book", tip = "保留尾音。", drill = "My BOOK." }));
            var result = AsJson(call().GetAwaiter().GetResult());
            Check(stub.Path == "/v1/responses", "Responses URL");
            request = Json.DeserializeObject(stub.Body);
            Check((string)At(request, "model") == "gpt-6.3-astra" && !(bool)At(request, "store"), "Astra");
            Check((bool)At(request, "text", "format", "strict") &&
                (string)At(request, "text", "format", "type") == "json_schema", "structured output");
            var schema = At(request, "text", "format", "schema");
            Check(String.Join(",", (object[])At(schema, "required")) == "heard,quote,focus,tip,drill,detail",
                "report fields required in the same request");
            Check(String.Join(",", (object[])At(schema, "properties", "focus", "enum")) ==
                "单音,词重音,节奏,连读,语调,清晰度,听不清", "focus categories");
            Check((int)At(request, "max_output_tokens") == 2048 &&
                  (string)At(request, "reasoning", "effort") == "low", "output budget");
            var content = At(request, "input", 0, "content");
            Check((string)At(content, 0, "type") == "input_audio" &&
                (string)At(content, 0, "audio_url") == "data:audio/wav;base64," + Convert.ToBase64String(wav), "WAV bytes");
            Check(((string)At(content, 1, "text")).Contains(prior) && ((string)At(request, "instructions")).Contains("美式"), "prior and variety");
            Check((string)At(result, "quote") == "book" && (string)At(result, "tip") == "保留尾音。" &&
                (string)At(result, "drill") == "My BOOK.", "structured fields after reasoning");
            Check((int)At(result, "inputTokens") == 431 && (int)At(result, "outputTokens") == 252, "usage");
            Check((string)At(result, "heard") == "" && (string)At(result, "detail") == "" &&
                  (string)At(result, "focus") == "", "legacy review without invented history");

            const string detail = "你读 book 时结尾很利落，接着读 is 时没有多出一个元音。保持这种衔接，先慢读两个词，再一口气读完整句。";
            const string heard = "My book is […] on the table.";
            stub.Response = Output("output_text", Json.Serialize(new {
                quote = "book is", tip = "把尾音 /k/ 顺势连到 is。", drill = "My BOOK is here.",
                heard, focus = "连读", detail
            }));
            int before = stub.Calls;
            result = AsJson(call().GetAwaiter().GetResult());
            Check(stub.Calls == before + 1, "one call for both practice hint and report");
            Check((string)At(result, "heard") == heard && (string)At(result, "detail") == detail &&
                  (string)At(result, "focus") == "连读", "report fields and partial transcription");
            Check((string)At(result, "quote") == "book is" && (string)At(result, "tip") == "把尾音 /k/ 顺势连到 is。" &&
                  (string)At(result, "drill") == "My BOOK is here.", "short feedback preserved");
            stub.Response = Output("output_text", Json.Serialize(new {
                quote = "", tip = "听不清，请重说。", drill = "", focus = "听不清", detail = "", heard = ""
            }));
            result = AsJson(call().GetAwaiter().GetResult());
            Check((string)At(result, "drill") == "" && (string)At(result, "quote") == "" &&
                  (string)At(result, "heard") == "" && (string)At(result, "detail") == "" &&
                  (string)At(result, "focus") == "听不清", "no English never falls back to previous exercise");
            stub.Response = Output("output_text", Json.Serialize(new {
                quote = "thought", tip = "请再说一遍。", drill = prior, focus = "听不清", detail, heard = "I […]"
            }));
            result = AsJson(call().GetAwaiter().GetResult());
            Check((string)At(result, "drill") == "" && (string)At(result, "quote") == "" &&
                  (string)At(result, "detail") == "" && (string)At(result, "heard") == "I […]",
                  "omit unreliable analysis while preserving audible fragments");

            OverviewTests(client, stub, wav);
            SingingTests(client, stub, wav);
            stub.Response = Output("refusal", Marker);
            Problem(call, 422, "无法点评");
            stub.Response = "{\"status\":\"incomplete\"}";
            Problem(call, 502, "未能完成");
            stub.Response = Output("output_text", Marker);
            Problem(call, 502, "格式");
            stub.Response = "<html>" + Marker + "</html>";
            Problem(call, 502, "格式");
            Problem(() => OpenAI.Post(client, Marker, live, RequestKind.Live, CancellationToken.None), 502, "WebRTC");
            stub.Status = 401;
            Problem(call, 401, "Key");
            stub.Status = 403;
            Problem(call, 403, "Astra");
            stub.Status = 429;
            Problem(call, 429, "频繁");
            stub.Response = Json.Serialize(new { error = new { code = "insufficient_quota", message = Marker } });
            Problem(call, 429, "额度");
            stub.Response = Json.Serialize(new { error = new { code = Marker, message = Marker } });
            stub.Status = 503;
            int calls = stub.Calls;
            Problem(call, 502, "暂时不可用");
            Check(stub.Calls == calls + 1, "no retry");
            stub.NetworkError = true;
            Problem(call, 502, "无法连接");
            calls = stub.Calls;
            Problem(() => OpenAI.Post(client, "", review, RequestKind.Review, CancellationToken.None), 401, "设置");
            Problem(() => OpenAI.Post(client, "bad\r\nkey", review, RequestKind.Review, CancellationToken.None), 401, "字符");
            Check(stub.Calls == calls, "bad auth never sent");
            using (var cancel = new CancellationTokenSource())
            {
                stub.Wait = true;
                var pending = OpenAI.Post(client, Marker, live, RequestKind.Live, cancel.Token);
                Check(!pending.IsCompleted, "in-flight");
                cancel.Cancel();
                Cancelled(pending);
                Cancelled(OpenAI.Live("", offer, "", "halo", "slow", cancel.Token));
                Cancelled(OpenAI.Review("", wav, "US", "", cancel.Token));
                Cancelled(OpenAI.Overview("", wav, "US", true, cancel.Token));
                Cancelled(OpenAI.Singing("", wav, "", cancel.Token));
            }
        }
        Console.WriteLine("PASS {0} assertions, {1} simulated HTTP calls, zero external requests", checks, stub.Calls);
    }
}
