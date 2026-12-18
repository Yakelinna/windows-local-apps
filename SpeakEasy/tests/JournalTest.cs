using System;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Row = System.Collections.Generic.Dictionary<string, object>;

internal static class JournalTest
{
    const string A = "20261213-102030-012345abcdef";
    const string B = "20261213-094521-123456abcdef";
    const string C = "20261213-135100-234567abcdef";
    const string D = "20261213-135101-234567abcdef";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

    static void Check(bool value, string message)
    {
        if (!value) throw new Exception(message);
    }

    static void Reject(Action action)
    {
        try { action(); }
        catch (InvalidDataException) { return; }
        throw new Exception("Invalid record unexpectedly accepted.");
    }

    static Row Object(object value) { return (Row)Json.DeserializeObject(Json.Serialize(value)); }
    static byte[] Encode(object value) { return Utf8.GetBytes(Json.Serialize(value)); }
    static Row Read(Journal journal, string id) { return (Row)Object(journal.Read(id))["record"]; }
    static string Notes(Journal journal, string id) { return File.ReadAllText(Path.Combine(journal.Folder(id), "练习记录.md")); }
    static Row[] Items(Journal journal) { return ((object[])Object(journal.List())["items"]).Cast<Row>().ToArray(); }

    static Row Fixture(string id, int revision = 1, bool final = false)
    {
        return Object(new {
            id, revision, final, started = "2026-12-13T10:20:30.456Z", mode = "live",
            scene = "咖啡店\n![link](https://example.invalid)", voice = "英式", pace = "自然",
            duration = 18, liveSeconds = 17.6, unconfirmed = false, skipped = 1,
            lines = new[] {
                new { role = "assistant", ms = 6100, text = "An oat latte?" },
                new { role = "user", ms = 1000, text = "An oat latte, please!" }
            },
            reviews = new[] {
                new { ms = 4000, seconds = 2.25, quote = "oat", tip = "留意尾音。", drill = "Oat milk.",
                      focus = "单音", detail = "放慢语速再听尾音。", heard = "An oat latte, please!",
                      inputTokens = 256, outputTokens = 91 }
            }
        });
    }

    static void Roundtrip(Journal journal)
    {
        Check(Items(journal).Length == 0 && !journal.CanSend(A), "empty journal");
        var draft = journal.Save(Encode(Fixture(A)));
        Check(draft.id == A && draft.saved && !draft.final && draft.meaningful, "draft state");
        Check(!journal.CanSend(A), "draft send guard");
        string folder = journal.Folder(A);
        string data = Path.Combine(folder, "数据.json"), notes = Path.Combine(folder, "练习记录.md");
        Check(File.Exists(data) && File.Exists(notes), "initial pair");
        string md = File.ReadAllText(notes);
        Check(md.Contains("未完成") && md.Contains("An oat latte?") && !md.Contains("Oat milk."), "draft markdown");
        Check(!Read(journal, A).ContainsKey("overviewNote"), "no new field in an old draft");
        Check(!md.Contains("![link]") && md.IndexOf("00:01") < md.IndexOf("00:06"), "escaped and sorted");
        Check((string)Object(journal.Read(A))["report"] == "", "empty report");
        Check(!journal.Save(Encode(Fixture(A, 1, true))).saved, "duplicate revision");
        Check(journal.Save(Encode(Fixture(A, 3))).saved, "newer revision");
        Check(!journal.Save(Encode(Fixture(A, 2, true))).saved, "late delivery");
        Check((int)Read(journal, A)["revision"] == 3, "latest record");

        // Force a sharing violation during JSON replacement; the earlier pair survives.
        using (File.Open(data, FileMode.Open, FileAccess.Read, FileShare.Read)) {
            Reject(() => journal.Save(Encode(Fixture(A, 4, true))));
        }
        Check(File.ReadAllText(notes) == md && (int)Read(journal, A)["revision"] == 3, "rollback");
        Check(Directory.GetFiles(folder).Length == 2, "temporary files removed");
        var final = journal.Save(Encode(Fixture(A, 5, true)));
        Check(final.final && final.saved && final.meaningful && journal.CanSend(A), "final ready");
        Check(!File.ReadAllText(notes).Contains("未完成"), "final markdown");
        Check(!journal.Save(Encode(Fixture(A, 6))).saved && !journal.Seal(A).saved, "final is immutable");
        Check(!(bool)Read(journal, A)["unconfirmed"], "seal preserves final");
        File.WriteAllText(Path.Combine(folder, "学习报告.md"), "复盘建议", Encoding.UTF8);
        Check((string)Object(journal.Read(A))["report"] == "复盘建议", "report BOM");
        var first = Items(journal).Single();
        Check((bool)first["hasReport"] && (int)first["reviewCount"] == 1 && (bool)first["meaningful"], "summary");
    }

    static void Sealing(Journal journal)
    {
        var blank = Fixture(B);
        blank["started"] = "2026-12-13T09:45:21Z";
        ((Row)((object[])blank["lines"])[1])["text"] = " … ";
        blank["reviews"] = new object[0];
        Check(!journal.Save(Encode(blank)).meaningful, "assistant only");
        var sealedBlank = journal.Seal(B);
        Check(sealedBlank.saved && sealedBlank.final && !sealedBlank.meaningful && !journal.CanSend(B), "empty guard");
        Check((bool)Read(journal, B)["unconfirmed"] && (int)Read(journal, B)["revision"] == 2, "forced live close");

        var solo = Fixture(C);
        solo["started"] = "2026-12-13T13:51:00Z";
        solo["mode"] = "solo";
        solo["lines"] = new object[0];
        Check(journal.Save(Encode(solo)).meaningful, "review alone meaningful");
        Reject(() => journal.Complete(C, null, 0, false, "不应写入跟练"));
        Check(journal.Seal(C).final && !(bool)Read(journal, C)["unconfirmed"] && journal.CanSend(C), "solo seal");
        string text = Notes(journal, C);
        Check(text.Contains("逐段点评") && text.Contains("跟读句") && text.Contains("Oat milk.")
            && text.Contains("放慢语速") && !text.Contains("整体发音观察"), "solo pronunciation details");
        Check(Items(journal).Select(x => (string)x["id"]).SequenceEqual(new[] { C, A, B }), "newest first");
    }

    static void Overviews(string sandbox)
    {
        var journal = new Journal(Path.Combine(sandbox, "overview"));
        var feedback = new {
            quote = "an oat latte", tip = "内容词清楚，语流连贯。", drill = "",
            focus = "节奏与清晰度", detail = "自然交谈时留意虚词的轻重变化。", heard = "",
            inputTokens = 1234, outputTokens = 98
        };
        Reject(() => journal.Complete(A, feedback, 90, false, null));
        var draft = Fixture(A, 3);
        draft["duration"] = 900;
        Check(journal.Save(Encode(draft)).saved, "draft for sampled overview");
        var result = journal.Complete(A, feedback, 357.25, true, null);
        Check(result.saved && result.final && result.meaningful && journal.CanSend(A), "ready for report");
        var record = Read(journal, A);
        var reviews = (object[])record["reviews"];
        Check(reviews.Length == 2 && Json.Serialize(reviews[0]) == Json.Serialize(((object[])draft["reviews"])[0]),
              "append without modifying previous entries");
        var last = (Row)reviews[1];
        Check((int)record["revision"] == 4 && !(bool)record["unconfirmed"] && !record.ContainsKey("overviewNote"),
              "completed overview keeps confirmation and original schema");
        Check((int)last["ms"] == 0 && Convert.ToDouble(last["seconds"]) == 357.25
            && (int)last["inputTokens"] == 1234 && (int)last["outputTokens"] == 98, "overview timing and tokens");
        string md = Notes(journal, A);
        Check(md.Contains("整体发音观察") && md.Contains(feedback.quote) && md.Contains(feedback.tip)
            && md.Contains(feedback.detail) && md.Contains(feedback.focus), "overall audio feedback");
        Check(md.Contains("时间跨度抽样") && md.Contains("不计拼接间隔") && md.Contains("噪声")
            && ((string)last["detail"]).Contains("时间跨度抽样"), "sample limitations");
        Check(md.Contains("An oat latte?") && md.Contains(@"An oat latte, please\!")
            && md.Contains("**你**") && md.Contains("**陪练**"), "both speakers preserved");
        foreach (var word in new[] { "逐段点评", "跟读", "下次复练", "Oat milk.", "放慢语速", "已跳过" })
            Check(!md.Contains(word), "live overview has no per-utterance exercises");
        Check(!journal.Complete(A, null, 0, false, "迟到的失败").saved
            && !journal.Save(Encode(Fixture(A, 99))).saved && !journal.Seal(A).saved
            && Notes(journal, A) == md, "late completion cannot overwrite a final record");

        var empty = Fixture(B);
        empty["reviews"] = new object[0];
        empty["unconfirmed"] = true;
        journal.Save(Encode(empty));
        string issue = "请求超时，未收到分析。";
        var failed = journal.Complete(B, null, 0, false, issue);
        var fallback = Read(journal, B);
        Check(failed.saved && failed.final && failed.meaningful && journal.CanSend(B)
            && (string)fallback["overviewNote"] == issue && (bool)fallback["unconfirmed"], "failure retains subtitles");
        Check(((object[])fallback["reviews"]).Length == 0 && Notes(journal, B).Contains(issue)
            && Notes(journal, B).Contains("An oat latte?") && Notes(journal, B).Contains(@"An oat latte, please\!")
            && !Notes(journal, B).Contains("原声示例"), "no invented feedback on failure");
        Check(!journal.Complete(B, feedback, 10, false, null).saved && Items(journal).Length == 2,
              "failed analysis remains immutable and listed");
        Reject(() => journal.Save(Encode(fallback))); // Only the server can write failure metadata.

        empty["id"] = C;
        journal.Save(Encode(empty));
        foreach (var seconds in new[] { 0, -1, Double.NaN, Double.PositiveInfinity })
            Reject(() => journal.Complete(C, feedback, seconds, false, null));
        foreach (string field in new[] { "ms", "wav", "detail", "outputTokens", "quote", "tip" }) {
            var invalid = Object(feedback);
            invalid[field] = field == "tip" ? "  " : (object)(-1);
            Reject(() => journal.Complete(C, invalid, 10, false, null));
        }
        Check(!(bool)Read(journal, C)["final"] && (int)Read(journal, C)["revision"] == 1,
            "invalid analysis leaves the draft intact");
        var racing = Enumerable.Range(0, 4).AsParallel()
            .Select(i => journal.Complete(C, feedback, 12, false, null)).ToArray();
        Check(racing.Count(r => r.saved) == 1 && ((object[])Read(journal, C)["reviews"]).Length == 1
            && !Notes(journal, C).Contains("时间跨度抽样"), "single unsampled completion under contention");

        empty["id"] = D;
        empty["lines"] = new object[0];
        journal.Save(Encode(empty));
        Check(!journal.Complete(D, null, 0, false, null).meaningful && !journal.CanSend(D)
            && Notes(journal, D).Contains("没有收到可用的原声分析结果"), "missing audio alone cannot trigger a report");
    }

    static void Guardrails(Journal journal, string root)
    {
        foreach (string id in new[] { "..", A + "\n", A + "/..", A.ToUpperInvariant(), @"..\outside", null }) {
            Reject(() => journal.Read(id));
            Reject(() => journal.Save(Encode(Fixture(id))));
            Reject(() => journal.Folder(id));
            Reject(() => journal.Seal(id));
            Check(!journal.CanSend(id), "invalid ID");
        }
        Reject(() => journal.Save(new byte[4 * 1024 * 1024 + 1]));
        Reject(() => journal.Save(new byte[] { 0xff }));
        Reject(() => journal.Save(Utf8.GetBytes("{")));
        foreach (string key in new[] { "key", "wav", "other" }) {
            var item = Fixture(D);
            item[key] = "unexpected";
            Reject(() => journal.Save(Encode(item)));
            foreach (string array in new[] { "lines", "reviews" }) {
                item = Fixture(D);
                ((Row)((object[])item[array])[0])[key] = "unexpected";
                Reject(() => journal.Save(Encode(item)));
            }
        }
        foreach (string key in new[] { "started", "mode", "duration", "revision", "liveSeconds", "final", "lines", "skipped" }) {
            var bad = Fixture(D);
            bad[key] = "invalid";
            Reject(() => journal.Save(Encode(bad)));
        }
        Check(!Directory.Exists(Path.Combine(root, D)), "bad input did not create a session");
        string broken = Directory.CreateDirectory(Path.Combine(root, D)).FullName;
        File.WriteAllText(Path.Combine(broken, "数据.json"), "{", Utf8);
        Check(Items(journal).Length == 3, "bad folder skipped");
        Reject(() => journal.Save(Encode(Fixture(D))));
    }

    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.U1)]
    static extern bool CreateSymbolicLink(string link, string target, int flags);

    static void Reparse(string sandbox, string root)
    {
        string link = Path.Combine(sandbox, "linked");
        if (!CreateSymbolicLink(link, root, 3) && !CreateSymbolicLink(link, root, 1)) {
            Console.WriteLine("SKIP: symbolic link privilege unavailable");
            return;
        }
        try {
            var linked = new Journal(link);
            Reject(() => linked.Read(A));
            Reject(() => linked.Save(Encode(Fixture(A))));
            Console.WriteLine("PASS: reparse guard");
        }
        finally { if ((File.GetAttributes(link) & FileAttributes.ReparsePoint) != 0) Directory.Delete(link); }
    }

    static void Concurrent(string root)
    {
        string path = Path.Combine(root, "race");
        var payloads = Enumerable.Range(1, 12).Select(n => {
            var draft = Fixture(A, n);
            draft["reviews"] = new object[0];
            return Encode(draft);
        }).ToArray();
        Parallel.ForEach(payloads, p => new Journal(path).Save(p));
        var journal = new Journal(path);
        Check((int)Read(journal, A)["revision"] == 12, "concurrent writes");
        Check(journal.Seal(A).meaningful && journal.CanSend(A), "learner text alone meaningful");
    }

    static void DuringBriefLock(string path, FileShare share, Action operation)
    {
        // Simulate a reader outside Journal's mutex. Acquire before the call
        // and release on a dedicated thread while the operation is retrying.
        using (var reader = File.Open(path, FileMode.Open, FileAccess.Read, share)) {
            var release = new Thread(() => { Thread.Sleep(100); reader.Dispose(); });
            release.Start();
            try { operation(); }
            finally { release.Join(); }
        }
    }

    static void FileContention(string sandbox)
    {
        var journal = new Journal(Path.Combine(sandbox, "locks"));
        var draft = Fixture(A);
        draft["reviews"] = new object[0];
        Check(journal.Save(Encode(draft)).saved, "first unlocked autosave");
        string folder = journal.Folder(A), data = Path.Combine(folder, "数据.json");
        string notes = Path.Combine(folder, "练习记录.md"), initial = Notes(journal, A);

        draft["revision"] = 2;
        draft["duration"] = 32;
        var next = Encode(draft);
        using (File.Open(data, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {
            try {
                journal.Save(next);
                throw new Exception("A persistent exclusive lock was ignored.");
            } catch (InvalidDataException error) {
                Check(error.Message.Contains("占用"), "persistent file lock is explained");
            }
        }
        Check((int)Read(journal, A)["revision"] == 1 && Notes(journal, A) == initial,
              "failed autosave preserves the previous snapshot");

        DuringBriefLock(data, FileShare.None, () =>
            Check((int)Read(journal, A)["revision"] == 1, "read recovers from an exclusive handle"));
        DuringBriefLock(data, FileShare.None, () =>
            Check(journal.Save(next).saved, "autosave recovers from an exclusive handle"));
        draft["revision"] = 3;
        draft["duration"] = 54;
        var latest = Encode(draft);
        DuringBriefLock(notes, FileShare.Read, () =>
            Check(journal.Save(latest).saved, "autosave recovers from a Markdown preview"));

        var review = new {
            quote = "oat latte", tip = "表达流畅。", drill = "", focus = "清晰度",
            detail = "重读自然。", heard = "", inputTokens = 100, outputTokens = 30
        };
        DuringBriefLock(data, FileShare.Read, () => {
            var receipt = journal.Complete(A, review, 26, false, null);
            Check(receipt.saved && receipt.final && receipt.meaningful, "final review committed once");
        });
        var record = Read(journal, A);
        Check((int)record["revision"] == 4 && (int)record["duration"] == 54
            && ((object[])record["reviews"]).Length == 1 && journal.CanSend(A),
            "latest conversation is ready for the report");
        string md = Notes(journal, A);
        Check(md.Contains(review.tip) && md.Contains("An oat latte?") && !md.Contains("未完成"),
            "final Markdown includes the overview and conversation");
        Check(Directory.GetFiles(folder).Length == 2, "no stale backup or temporary files after retries");
    }

    static int Main()
    {
        string temp = Path.GetFullPath(Path.GetTempPath());
        string sandbox = Path.Combine(temp, "SpeakEasy-Journal-" + Guid.NewGuid().ToString("N"));
        string root = Path.Combine(sandbox, "学习记录");
        try {
            var journal = new Journal(root);
            Roundtrip(journal);
            Sealing(journal);
            Guardrails(journal, root);
            Reparse(sandbox, root);
            Concurrent(sandbox);
            Overviews(sandbox);
            FileContention(sandbox);
            Console.WriteLine("PASS: journal files, report, stale writes, rollback, sealing, schema, concurrency, live overview, Windows file locks");
            return 0;
        }
        catch (Exception error) {
            Console.WriteLine(error.GetType().Name + ": " + error.Message);
            if (error.TargetSite != null) Console.WriteLine(error.TargetSite.Name);
            return 1;
        }
        finally {
            if (Directory.Exists(sandbox) && Path.GetFullPath(sandbox).StartsWith(temp, StringComparison.OrdinalIgnoreCase)
                && Path.GetFileName(sandbox).StartsWith("SpeakEasy-Journal-") && !Directory.Exists(Path.Combine(sandbox, "linked")))
                Directory.Delete(sandbox, true);
        }
    }
}
