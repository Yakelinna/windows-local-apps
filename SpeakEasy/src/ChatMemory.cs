using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Row = System.Collections.Generic.Dictionary<string, object>;

internal sealed class MemoryView
{
    public bool enabled { get; set; }
    public string note { get; set; }
    public string[] recent { get; set; }
}

internal sealed class ChatMemory
{
    const string Clue = "续聊.txt";
    const int MaxRecord = 4 * 1024 * 1024;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly Regex SessionId = new Regex(@"\A[0-9]{8}-[0-9]{6}-[0-9a-f]{12}\z");
    readonly string root, settings;

    internal ChatMemory(string historyRoot)
    {
        if (historyRoot == null || !Regex.IsMatch(historyRoot, @"\A[A-Za-z]:[\\/]")
            || Regex.IsMatch(historyRoot, @"(?:^|[\\/])\.\.?(?:[\\/]|$)"))
            throw new InvalidDataException("续聊记录目录无效。");
        root = Path.GetFullPath(historyRoot).TrimEnd('\\', '/');
        if (root.Length <= 3) throw new InvalidDataException("续聊记录目录无效。");
        settings = Path.Combine(root, ".续聊偏好.json");
    }

    // Inspect ancestors before descending into them. In particular, never
    // follow a junction substituted for the history folder or a session.
    static bool Normal(string path, bool directory = false)
    {
        FileAttributes attrs;
        try { attrs = File.GetAttributes(path); }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        if ((attrs & FileAttributes.ReparsePoint) != 0 || ((attrs & FileAttributes.Directory) != 0) != directory)
            throw new InvalidDataException("续聊记录路径异常。");
        return true;
    }

    static bool Ready(DirectoryInfo dir, bool create)
    {
        if (dir.Parent != null && !Ready(dir.Parent, create)) return false;
        if (Normal(dir.FullName, true)) return true;
        if (!create) return false;
        Directory.CreateDirectory(dir.FullName);
        return Normal(dir.FullName, true);
    }

    static string ReadText(string file, int limit)
    {
        using (var reader = new BinaryReader(File.OpenRead(file))) {
            long size = reader.BaseStream.Length;
            if (size <= 0 || size > limit) throw new InvalidDataException();
            byte[] bytes = reader.ReadBytes((int)size);
            if (bytes.Length != size) throw new InvalidDataException();
            var text = Utf8.GetString(bytes);
            return text.StartsWith("\uFEFF", StringComparison.Ordinal) ? text.Substring(1) : text;
        }
    }

    static Row Json(string file, int limit)
    {
        return new JavaScriptSerializer { MaxJsonLength = limit, RecursionLimit = 10 }
            .DeserializeObject(ReadText(file, limit)) as Row;
    }

    static bool ValidNote(string value)
    {
        return value != null && value.Length <= 300 &&
            !value.Any(c => Char.IsControl(c) && c != '\n' && c != '\r' && c != '\t') &&
            Utf8.GetByteCount(value) <= 1200;
    }

    MemoryView Preferences()
    {
        var view = new MemoryView { note = "", recent = new string[0] };
        try {
            // Only a missing preference file means a first launch. An unreadable,
            // locked or damaged preference file must never enable sharing.
            if (!Normal(settings)) { view.enabled = true; return view; }
            var row = Json(settings, 4096);
            object enabled, note;
            if (row != null && row.Count == 2 && row.TryGetValue("enabled", out enabled)
                && row.TryGetValue("note", out note) && enabled is bool && ValidNote(note as string)) {
                view.enabled = (bool)enabled;
                view.note = (string)note;
            }
        } catch (Exception) { /* fail closed */ }
        return view;
    }

    IEnumerable<string> Sessions()
    {
        foreach (var folder in Directory.EnumerateDirectories(root)) {
            string id = Path.GetFileName(folder);
            DateTime date;
            if (SessionId.IsMatch(id) && DateTime.TryParseExact(id.Substring(0, 15), "yyyyMMdd-HHmmss",
                CultureInfo.InvariantCulture, DateTimeStyles.None, out date)) yield return id;
        }
    }

    static string Hint(string dir, string id)
    {
        string clue = Path.Combine(dir, Clue);
        // Most older sessions predate memory. Check for a missing file without
        // throwing an exception for every such directory on voice startup.
        if (!Normal(dir, true) || !File.Exists(clue) || !Normal(clue)) return null;
        string value = ReadText(clue, 1024);
        // Accept a single editor-added line ending, but never a multi-line file.
        if (value.EndsWith("\r\n", StringComparison.Ordinal)) value = value.Substring(0, value.Length - 2);
        else if (value.EndsWith("\n", StringComparison.Ordinal)) value = value.Substring(0, value.Length - 1);
        if (value.Any(c => Char.IsControl(c) || c == '\u2028' || c == '\u2029')) return null;
        value = value.Trim();
        if (value.Length == 0 || value.Length > 180 || value == "-") return null;
        string report = Path.Combine(dir, "学习报告.md"), data = Path.Combine(dir, "数据.json");
        if (!Normal(report) || !Normal(data)) return null;
        using (var file = File.OpenRead(report))
            if (file.Length == 0 || file.Length > MaxRecord) return null;

        // Only validate candidate records with an actual hint and report.
        // No transcript, review or report text is copied into MemoryView.
        Row row = Json(data, MaxRecord);
        object key, final, mode;
        if (row == null || !row.TryGetValue("id", out key) || id != key as string
            || !row.TryGetValue("mode", out mode) || mode as string != "live"
            || !row.TryGetValue("final", out final) || !Object.Equals(final, true)) return null;
        return id.Substring(0, 4) + "-" + id.Substring(4, 2) + "-" + id.Substring(6, 2) + " · " + value;
    }

    MemoryView Preview(MemoryView view)
    {
        var recent = new List<string>(4);
        foreach (string id in Sessions().OrderByDescending(s => s, StringComparer.Ordinal)) {
            try {
                string hint = Hint(Path.Combine(root, id), id);
                if (hint != null) recent.Add(hint);
                if (recent.Count == 4) break;
            } catch (Exception) { /* Ignore a damaged, busy or partially written session. */ }
        }
        view.recent = recent.ToArray();
        return view;
    }

    void Write(bool enabled, string note)
    {
        if (!ValidNote(note)) throw new InvalidDataException("个人背景最多 300 字，请检查内容。");
        bool replace = Normal(settings);
        var bytes = Utf8.GetBytes(new JavaScriptSerializer().Serialize(new { enabled, note }));
        string temp = Path.Combine(root, Guid.NewGuid().ToString("N") + ".tmp");
        bool owned = false;
        try {
            using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                owned = true;
                file.Write(bytes, 0, bytes.Length);
                file.Flush(true);
            }
            if (replace) File.Replace(temp, settings, null);
            else File.Move(temp, settings);
            owned = false;
        } finally {
            if (owned) File.Delete(temp);
        }
    }

    // Coordinate separate application windows without blocking voice startup
    // on a concurrent save. A busy reader falls back to no shared context.
    MemoryView Access(bool write, Func<MemoryView> action)
    {
        try {
            using (var gate = new Mutex(false, @"Local\SpeakEasy.ChatMemory.v1")) {
                try { if (!gate.WaitOne(write ? 2000 : 120)) throw new IOException(); }
                catch (AbandonedMutexException) { }
                try {
                    if (!Ready(new DirectoryInfo(root), write))
                        return new MemoryView { enabled = true, note = "", recent = new string[0] };
                    return action();
                } finally { gate.ReleaseMutex(); }
            }
        } catch (Exception error) {
            if (!write) return new MemoryView { enabled = false, note = "", recent = new string[0] };
            if (error is InvalidDataException) throw;
            throw new InvalidDataException("无法更新续聊记忆，请检查目录权限和文件占用情况。");
        }
    }

    internal MemoryView Read()
    {
        return Access(false, () => Preview(Preferences()));
    }

    internal MemoryView Save(bool enabled, string note)
    {
        return Access(true, () => {
            Write(enabled, note);
            return Preview(new MemoryView { enabled = enabled, note = note });
        });
    }

    internal MemoryView Forget()
    {
        return Access(true, () => {
            var view = Preferences();
            Write(view.enabled, "");
            view.note = "";
            bool failed = false;
            foreach (string id in Sessions()) {
                string dir = Path.Combine(root, id);
                string file = Path.Combine(dir, Clue);
                try {
                    if (Normal(dir, true) && Normal(file)) File.Delete(file);
                }
                catch (InvalidDataException) { /* A link is never a memory file. */ }
                catch (IOException) { failed = true; }
                catch (UnauthorizedAccessException) { failed = true; }
            }
            if (failed) throw new InvalidDataException("部分续聊小结未能清除，请检查文件占用或权限后重试。");
            return view;
        });
    }
}
