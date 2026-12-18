using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

internal static class ChatMemoryTest
{
    const string Clue = "续聊.txt", Data = "数据.json", Report = "学习报告.md";
    static readonly Encoding Utf8 = new UTF8Encoding(false);
    static int count;

    static void Check(bool condition, string test)
    {
        if (!condition) throw new Exception("Failed: " + test);
        count++;
    }

    static void Reject(Action action)
    {
        try { action(); }
        catch (InvalidDataException) { count++; return; }
        throw new Exception("Expected InvalidDataException");
    }

    static string Session(string root, int day, string clue, string mode = "live", bool final = true)
    {
        string id = new DateTime(2026, 12, day, 11, 20, 45)
            .ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + "-012345abcdef";
        string dir = Directory.CreateDirectory(Path.Combine(root, id)).FullName;
        File.WriteAllText(Path.Combine(dir, Data), new JavaScriptSerializer().Serialize(new {
            id, mode, final, revision = 2, started = "2026-12-01T02:20:45Z", scene = "cafe", duration = 42,
            voice = "gleam", pace = "natural", skipped = 0, unconfirmed = false, liveSeconds = 42,
            lines = new[] { new { role = "user", ms = 100, text = "PRIVATE_CAPTION" } },
            reviews = new object[0]
        }), Utf8);
        File.WriteAllText(Path.Combine(dir, Report), "PRIVATE_REPORT", Utf8);
        File.WriteAllText(Path.Combine(dir, "练习记录.md"), "PRIVATE_NOTES", Utf8);
        if (clue != null) File.WriteAllText(Path.Combine(dir, Clue), clue, Utf8);
        return dir;
    }

    static void Preferences(string root)
    {
        var memory = new ChatMemory(root);
        var view = memory.Read();
        Check(view.enabled && view.note == "" && view.recent.Length == 0 && !Directory.Exists(root),
              "first launch without creating storage");
        const string note = "我在学英语。\nI enjoy coffee. ☕";
        view = memory.Save(false, note);
        Check(!view.enabled && view.note == note, "save multiline note");
        view = new ChatMemory(root).Read();
        Check(!view.enabled && view.note == note, "reload after restart");
        Reject(() => memory.Save(true, new string('字', 301)));
        Reject(() => memory.Save(true, "bad\0note"));
        Check(!memory.Read().enabled && memory.Read().note == note, "rejected update is atomic");
        var path = Directory.GetFiles(root).Single();
        using (File.Open(path, FileMode.Open, FileAccess.Read, FileShare.None)) {
            Check(!memory.Read().enabled, "locked settings fail closed");
            Reject(() => memory.Save(true, "locked update"));
        }
        Check(memory.Read().note == note && Directory.GetFiles(root).Length == 1, "no orphan file");
        foreach (string broken in new[] { "", "{", "null", "{\"enabled\":true}",
                 "{\"enabled\":\"true\",\"note\":\"unsafe\"}", "{\"enabled\":true,\"note\":null}" }) {
            File.WriteAllText(path, broken, Utf8);
            view = memory.Read();
            Check(!view.enabled && view.note == "", "damaged settings fail closed");
        }
        var max = new string('字', 300);
        memory.Save(true, max);
        Check(memory.Read().enabled && memory.Read().note == max, "recover damaged preferences");
        view = memory.Forget();
        Check(view.enabled && view.note == "" && memory.Read().enabled, "erase preserves enabled state");
    }

    static void History(string root)
    {
        var memory = new ChatMemory(root);
        const string note = "我的背景";
        memory.Save(false, note);
        var first = Session(root, 1, "Old");
        var second = Session(root, 2, "Second");
        Session(root, 3, "Third");
        Session(root, 4, "演出");
        string fifth = Session(root, 5, null);
        File.WriteAllText(Path.Combine(fifth, Clue), "  去过京都。  \r\n", Encoding.UTF8);
        Session(root, 6, " - \n");
        Session(root, 7, "单句", "solo");
        Session(root, 8, "草稿", "live", false);
        Session(root, 9, "多行\n说明");
        File.Delete(Path.Combine(Session(root, 10, "无报告"), Report));
        File.WriteAllText(Path.Combine(Session(root, 11, "空报告"), Report), "", Utf8);
        Session(root, 12, new string('字', 181));
        File.WriteAllText(Path.Combine(Session(root, 13, "坏数据"), Data), "{", Utf8);
        File.WriteAllBytes(Path.Combine(Session(root, 14, "坏编码"), Clue), new byte[] { 0xff });
        File.WriteAllText(Path.Combine(Session(root, 15, "记录不匹配"), Data),
                          File.ReadAllText(Path.Combine(first, Data)), Utf8);
        Session(root, 16, "");
        Session(root, 17, null);
        string badDate = Directory.CreateDirectory(Path.Combine(root, "20261301-101010-111111111111")).FullName;
        File.WriteAllText(Path.Combine(badDate, Clue), "unrelated", Utf8);
        var view = memory.Read();
        Check(!view.enabled && view.note == note && view.recent.SequenceEqual(new[] {
            "2026-12-05 · 去过京都。", "2026-12-04 · 演出", "2026-12-03 · Third", "2026-12-02 · Second"
        }), "latest four eligible notes in local preview even when disabled");
        Check(!new JavaScriptSerializer().Serialize(view).Contains("PRIVATE_"), "no other text exposed");
        foreach (string name in new[] { Clue, Report, Data }) {
            using (File.Open(Path.Combine(fifth, name), FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                Check(memory.Read().recent.Last() == "2026-12-01 · Old", "skip occupied " + name);
        }
        string boundary = new string('中', 180);
        var latest = Session(root, 18, boundary);
        Check(memory.Read().recent.First() == "2026-12-18 · " + boundary, "180 characters allowed");
        using (File.Open(Path.Combine(latest, Clue), FileMode.Open, FileAccess.Read, FileShare.Read))
            Reject(() => memory.Forget());
        Check(File.Exists(Path.Combine(latest, Clue)), "locked clue not silently reported as removed");
        view = memory.Forget();
        Check(!view.enabled && view.note == "" && view.recent.Length == 0 && memory.Read().recent.Length == 0,
              "erase preserves disabled state");
        Check(!File.Exists(Path.Combine(first, Clue)) && !File.Exists(Path.Combine(second, Clue))
            && !File.Exists(Path.Combine(latest, Clue)), "erase includes older entries");
        Check(File.ReadAllText(Path.Combine(first, Data)).Contains("PRIVATE_CAPTION")
            && File.ReadAllText(Path.Combine(first, Report)) == "PRIVATE_REPORT"
            && File.ReadAllText(Path.Combine(first, "练习记录.md")) == "PRIVATE_NOTES"
            && File.ReadAllText(Path.Combine(badDate, Clue)) == "unrelated", "other files preserved");
    }

    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.U1)]
    static extern bool CreateSymbolicLink(string link, string target, int flags);

    static void Links(string sandbox)
    {
        string root = Directory.CreateDirectory(Path.Combine(sandbox, "safe")).FullName;
        string outside = Session(Path.Combine(sandbox, "outside"), 20, "private");
        string link = Path.Combine(root, Path.GetFileName(outside));
        if (!CreateSymbolicLink(link, outside, 3) && !CreateSymbolicLink(link, outside, 1)) {
            Console.WriteLine("SKIP: no symbolic link privilege");
            return;
        }
        try {
            var memory = new ChatMemory(root);
            Check(memory.Read().recent.Length == 0, "ignore linked session");
            memory.Forget();
            Reject(() => new ChatMemory(link).Save(true, "no"));
            Check(File.ReadAllText(Path.Combine(outside, Clue)) == "private", "linked target untouched");
        }
        finally { Directory.Delete(link); }
    }

    static int Main()
    {
        string temp = Path.GetFullPath(Path.GetTempPath());
        string sandbox = Path.Combine(temp, "se-memory-" + Guid.NewGuid().ToString("N"));
        try {
            Reject(() => new ChatMemory(@"..\outside"));
            Reject(() => new ChatMemory(Path.Combine(sandbox, "..", "outside")));
            Preferences(Path.Combine(sandbox, "settings"));
            History(Path.Combine(sandbox, "history"));
            Links(sandbox);
            Console.WriteLine("PASS: {0} chat memory checks", count);
            return 0;
        }
        catch (Exception e) { Console.WriteLine(e.ToString()); return 1; }
        finally {
            if (Directory.Exists(sandbox) && Path.GetFullPath(sandbox).StartsWith(temp, StringComparison.OrdinalIgnoreCase)
                && Path.GetFileName(sandbox).StartsWith("se-memory-", StringComparison.Ordinal)
                && !Directory.Exists(Path.Combine(sandbox, "safe", "20261220-112045-012345abcdef")))
                Directory.Delete(sandbox, true);
        }
    }
}
