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

internal sealed class SaveResult
{
    public string id { get; set; }
    public bool saved { get; set; }
    public bool final { get; set; }
    public bool meaningful { get; set; }
}

internal sealed class Journal
{
    const int Limit = 4 * 1024 * 1024;
    const string Data = "数据.json", Notes = "练习记录.md", Report = "学习报告.md";
    internal const string Detail = "语法与生词.md";
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly Regex SafeId = new Regex(@"\A[0-9]{8}-[0-9]{6}-[0-9a-f]{12}\z");
    static readonly CultureInfo Inv = CultureInfo.InvariantCulture;
    static readonly string[] RecordKeys = { "id", "revision", "final", "started", "mode", "scene", "voice",
        "pace", "duration", "liveSeconds", "unconfirmed", "skipped", "lines", "reviews" };
    readonly string root;

    internal Journal(string historyRoot)
    {
        Check(historyRoot != null && Regex.IsMatch(historyRoot, @"\A[A-Za-z]:[\\/]"), "学习记录目录无效。");
        root = Path.GetFullPath(historyRoot);
    }

    static void Check(bool ok, string error = "练习记录的格式不正确。")
    {
        if (!ok) throw new InvalidDataException(error);
    }

    // Multiple app windows can finish writing at the same time. Serialize the
    // read/compare/replace operation across processes in this Windows session.
    static T Access<T>(Func<T> action)
    {
        try {
            using (var gate = new Mutex(false, @"Local\SpeakEasy.Journal.v1")) {
                try { Check(gate.WaitOne(10000), "学习记录正在使用中，请稍后再试。"); }
                catch (AbandonedMutexException) { /* ownership was transferred */ }
                try { return action(); }
                finally { gate.ReleaseMutex(); }
            }
        }
        catch (InvalidDataException) { throw; }
        catch (UnauthorizedAccessException) { throw new InvalidDataException("无法访问学习记录，请检查文件夹权限。"); }
        catch (IOException ex) {
            if (Busy(ex)) throw new InvalidDataException("学习记录文件正被占用，请关闭正在编辑此记录的窗口后重试。");
            int code = ex.HResult & 0xffff;
            if (code == 112 || code == 39) throw new InvalidDataException("学习记录所在磁盘空间不足，请释放空间后重试。");
            if (code == 206) throw new InvalidDataException("学习记录路径过长，请将声伴放到较短的路径。");
            throw new InvalidDataException("无法读写学习记录（Windows 错误 0x" + ex.HResult.ToString("X8", Inv) + "）。");
        }
        catch (ArgumentException) { throw new InvalidDataException("练习记录的格式或文字编码不正确。"); }
        catch (InvalidOperationException) { throw new InvalidDataException("练习记录格式不正确或内容过长。"); }
    }

    static bool Busy(IOException error)
    {
        return error.HResult == unchecked((int)0x80070020) || error.HResult == unchecked((int)0x80070021);
    }

    // A preview or indexer may briefly hold a handle without delete sharing.
    // Retry just the blocked I/O, never the whole commit or the audio request.
    static void WithFileRetry(Action operation)
    {
        for (int attempt = 0; ; attempt++) {
            try { operation(); return; }
            catch (IOException ex) {
                if (!Busy(ex) || attempt == 5) throw;
                Thread.Sleep(30 << attempt);
            }
        }
    }

    static void DiscardScratchFile(string path)
    {
        // Cleanup of our own random .tmp / .bak must not turn a committed
        // revision into a reported failure or hide the original write error.
        try { WithFileRetry(() => File.Delete(path)); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    static bool Exists(string path, bool directory = false)
    {
        FileAttributes flags;
        try { flags = File.GetAttributes(path); }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        Check((flags & FileAttributes.ReparsePoint) == 0 &&
              directory == ((flags & FileAttributes.Directory) != 0), "学习记录路径异常，已拒绝访问。");
        return true;
    }

    internal static bool DirectoryReady(DirectoryInfo folder, bool create)
    {
        if (folder.Parent != null && !DirectoryReady(folder.Parent, create)) return false;
        if (Exists(folder.FullName, true)) return true;
        if (!create) return false;
        Directory.CreateDirectory(folder.FullName);
        return Exists(folder.FullName, true);
    }

    string Location(string id, bool create)
    {
        Check(id != null && SafeId.IsMatch(id), "练习编号无效。");
        string path = Path.Combine(root, id);
        Check(DirectoryReady(new DirectoryInfo(path), create), "找不到这次练习。");
        // Also protect files opened later by Explorer or the report generator.
        Exists(Path.Combine(path, Data));
        Exists(Path.Combine(path, Notes));
        Exists(Path.Combine(path, Report));
        return path;
    }

    static byte[] Bytes(string path)
    {
        byte[] result = null;
        WithFileRetry(() => {
            Check(Exists(path), "找不到这次练习。");
            using (var stream = File.OpenRead(path)) {
                Check(stream.Length <= Limit, "单个记录文件不能超过 4 MB。");
                using (var reader = new BinaryReader(stream)) result = reader.ReadBytes((int)stream.Length);
            }
        });
        return result;
    }

    static Row Fields(object value, params string[] keys)
    {
        var row = value as Row;
        Check(row != null && row.Count == keys.Length && keys.All(row.ContainsKey));
        return row;
    }

    static void Integer(Row row, string name)
    {
        Check(row[name] is int && (int)row[name] >= 0);
    }

    static double Number(object value)
    {
        Check(value is int || value is long || value is decimal || value is double);
        double n = Convert.ToDouble(value, Inv);
        Check(n >= 0 && !Double.IsInfinity(n));
        return n;
    }

    static DateTime Started(Row row)
    {
        DateTime value;
        Check(DateTime.TryParseExact(row["started"] as string, "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'Z'",
              Inv, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out value));
        return value;
    }

    static JavaScriptSerializer Serializer()
    {
        return new JavaScriptSerializer { MaxJsonLength = Limit, RecursionLimit = 10 };
    }

    static void ValidateReview(object entry)
    {
        var review = Fields(entry, "ms", "seconds", "quote", "tip", "drill", "focus",
                            "detail", "heard", "inputTokens", "outputTokens");
        Integer(review, "ms"); Integer(review, "inputTokens"); Integer(review, "outputTokens");
        Number(review["seconds"]);
        foreach (string key in new[] { "quote", "tip", "drill", "focus", "detail", "heard" })
            Check(review[key] is string);
    }

    static bool ValidNote(string value)
    {
        return !String.IsNullOrWhiteSpace(value) && value.Length <= 512 && !value.Any(Char.IsControl);
    }

    static Row Parse(byte[] body, string expectedId = null)
    {
        Check(body != null && body.Length <= Limit, "单次练习记录不能超过 4 MB。");
        var record = Serializer().DeserializeObject(Utf8.GetString(body)) as Row;
        bool note = record != null && record.ContainsKey("overviewNote");
        Fields(record, note ? RecordKeys.Concat(new[] { "overviewNote" }).ToArray() : RecordKeys);
        string id = record["id"] as string, mode = record["mode"] as string;
        Check(id != null && SafeId.IsMatch(id) && (expectedId == null || expectedId == id));
        Check(mode == "live" || mode == "solo");
        Check(record["final"] is bool && record["unconfirmed"] is bool);
        // Only Complete can create a failure note. Never add a field to old
        // records, or accept a client-provided failure reason on the save route.
        if (note) Check(expectedId != null && mode == "live" && (bool)record["final"]
            && ValidNote(record["overviewNote"] as string));
        Check(record["scene"] is string && record["voice"] is string && record["pace"] is string);
        Check(record["lines"] is object[] && record["reviews"] is object[]);
        Started(record);
        Integer(record, "revision"); Integer(record, "duration"); Integer(record, "skipped");
        Number(record["liveSeconds"]);
        foreach (object entry in (object[])record["lines"]) {
            var line = Fields(entry, "role", "ms", "text");
            string role = line["role"] as string;
            Check((role == "user" || role == "assistant") && line["text"] is string);
            Integer(line, "ms");
        }
        foreach (object entry in (object[])record["reviews"]) ValidateReview(entry);
        return record;
    }

    static bool Meaningful(Row row)
    {
        return ((object[])row["reviews"]).Length > 0 ||
            ((object[])row["lines"]).Cast<Row>().Any(l => (string)l["role"] == "user" &&
                ((string)l["text"]).Any(Char.IsLetterOrDigit));
    }

    static void AtomicWrite(string target, byte[] bytes, string backup = null)
    {
        string temp = Path.Combine(Path.GetDirectoryName(target), Guid.NewGuid().ToString("N") + ".tmp");
        bool owned = false;
        try {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                owned = true;
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            bool replace = Exists(target);
            WithFileRetry(() => {
                if (replace) File.Replace(temp, target, backup);
                else File.Move(temp, target);
            });
            owned = false;
        }
        finally { if (owned) DiscardScratchFile(temp); }
    }

    static SaveResult Result(Row record, bool saved)
    {
        return new SaveResult {
            id = (string)record["id"], saved = saved,
            final = (bool)record["final"], meaningful = Meaningful(record)
        };
    }

    internal bool CanSend(string id, bool conversation = false)
    {
        try {
            return Access(() => {
                var record = Parse(Bytes(Path.Combine(Location(id, false), Data)), id);
                if (!(bool)record["final"]) return false;
                if (!conversation) return Meaningful(record);
                return (string)record["mode"]=="live" && ((object[])record["lines"]).Cast<Row>()
                    .Any(line=>(string)line["role"]=="user" && ((string)line["text"]).Any(Char.IsLetter));
            });
        }
        catch (InvalidDataException) { return false; }
    }

    internal SaveResult Seal(string id)
    {
        return Access(() => {
            var record = Parse(Bytes(Path.Combine(Location(id, false), Data)), id);
            if ((bool)record["final"]) return Result(record, false);
            if ((string)record["mode"] == "live") record["unconfirmed"] = true;
            return Finish(record);
        });
    }

    internal SaveResult Complete(string id, object feedback, double seconds, bool sampled, string issue)
    {
        return Access(() => {
            var record = Parse(Bytes(Path.Combine(Location(id, false), Data)), id);
            if ((bool)record["final"]) return Result(record, false);
            Check((string)record["mode"] == "live", "只有实时对话可以追加整体分析。");
            if (feedback == null) {
                record["overviewNote"] = ValidNote(issue) ? issue.Trim() : "没有收到可用的原声分析结果。";
            } else {
                var json = Serializer();
                var row = Fields(json.DeserializeObject(json.Serialize(feedback)),
                    "quote", "tip", "drill", "focus", "detail", "heard", "inputTokens", "outputTokens");
                row.Add("ms", 0);
                row.Add("seconds", seconds);
                ValidateReview(row);
                Check(seconds > 0 && !String.IsNullOrWhiteSpace((string)row["tip"]));
                if (sampled) row["detail"] = "本次按时间跨度抽样，判断语速和节奏时不计拼接间隔。" + row["detail"];
                record["reviews"] = ((object[])record["reviews"]).Concat(new object[] { row }).ToArray();
            }
            // Unlike sealing an interrupted draft, this preserves the usage
            // confirmation already received when the call ended.
            return Finish(record);
        });
    }

    SaveResult Finish(Row record)
    {
        Check((int)record["revision"] < Int32.MaxValue);
        record["revision"] = (int)record["revision"] + 1;
        record["final"] = true;
        return SaveRecord(record);
    }

    internal SaveResult Save(byte[] body)
    {
        return Access(() => SaveRecord(Parse(body)));
    }

    SaveResult SaveRecord(Row record)
    {
        string id = (string)record["id"], folder = Location(id, true);
        string path = Path.Combine(folder, Data), notes = Path.Combine(folder, Notes);
        if (Exists(path)) {
            Row previous = Parse(Bytes(path), id);
            if ((bool)previous["final"] || (int)previous["revision"] >= (int)record["revision"])
                return Result(previous, false);
        }
        // Store only the validated object, never the original request bytes.
        byte[] json = Utf8.GetBytes(Serializer().Serialize(record)), md = Utf8.GetBytes(Markdown(record));
        Check(json.Length <= Limit && md.Length <= Limit, "单个记录文件不能超过 4 MB。");
        string backup = Exists(notes) ? Path.Combine(folder, Guid.NewGuid().ToString("N") + ".bak") : null;
        AtomicWrite(notes, md, backup);
        // JSON is the authoritative commit. Roll back the readable view if it fails.
        try { AtomicWrite(path, json); }
        catch {
            if (backup != null) WithFileRetry(() => File.Replace(backup, notes, null));
            else WithFileRetry(() => File.Delete(notes));
            throw;
        }
        if (backup != null) DiscardScratchFile(backup);
        return Result(record, true);
    }

    internal string Folder(string id)
    {
        return Access(() => {
            string folder = Location(id, false);
            Check(Exists(Path.Combine(folder, Data)), "找不到这次练习。");
            return folder;
        });
    }

    internal object Read(string id)
    {
        return Access<object>(() => {
            string folder = Location(id, false);
            var record = Parse(Bytes(Path.Combine(folder, Data)), id);
            string path = Path.Combine(folder, Report);
            string report = Exists(path) ? Utf8.GetString(Bytes(path)).TrimStart('\uFEFF') : "";
            return new { record, report };
        });
    }

    internal string ReadDetail(string id)
    {
        return Access(() => {
            string file = Path.Combine(Location(id,false), Detail);
            return Exists(file) ? Utf8.GetString(Bytes(file)).TrimStart('\uFEFF').Trim() : "";
        });
    }

    internal object List()
    {
        return Access<object>(() => {
            var entries = new List<KeyValuePair<DateTime, object>>();
            if (DirectoryReady(new DirectoryInfo(root), false))
                foreach (string folder in Directory.EnumerateDirectories(root)) {
                    string id = Path.GetFileName(folder);
                    if (!SafeId.IsMatch(id)) continue;
                    try {
                        Check(Exists(folder, true));
                        Row row = Parse(Bytes(Path.Combine(folder, Data)), id);
                        var item = new {
                            id, started = row["started"], mode = row["mode"], scene = row["scene"],
                            duration = row["duration"], final = row["final"], meaningful = Meaningful(row),
                            reviewCount = ((object[])row["reviews"]).Length,
                            hasReport = Exists(Path.Combine(folder, Report))
                        };
                        entries.Add(new KeyValuePair<DateTime, object>(Started(row), item));
                    }
                    // A damaged or moved folder should not hide other practice sessions.
                    catch (InvalidDataException) { }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                    catch (ArgumentException) { }
                    catch (InvalidOperationException) { }
                }
            return new { items = entries.OrderByDescending(x => x.Key).Select(x => x.Value).ToArray() };
        });
    }

    static string Time(int seconds)
    {
        return String.Format(Inv, "{0:00}:{1:00}", seconds / 60, seconds % 60);
    }

    // Keep untrusted transcripts and generated suggestions out of Markdown markup.
    static string Text(object value)
    {
        string line = Regex.Replace((string)value, @"[\p{Cc}\p{Zl}\p{Zp}]+", " ").Trim();
        return Regex.Replace(line, @"[\\*_~\x60\[\]|<>!&]", @"\$&");
    }

    static void LiveOverview(StringBuilder md, Row record, List<Row> reviews)
    {
        md.AppendLine().AppendLine("## 整体发音观察").AppendLine();
        if (record.ContainsKey("overviewNote")) {
            md.AppendLine("未能生成整体原声分析。" + Text(record["overviewNote"]));
            return;
        }
        if (reviews.Count == 0) {
            md.AppendLine((bool)record["final"] ? "本次没有收到原声分析结果。" : "尚未收到整体原声分析。");
            return;
        }
        // Complete appends one overview at ms=0. Earlier versions could also
        // have per-utterance reviews, retained in JSON for the history viewer.
        var overview = reviews.Last();
        if ((int)overview["ms"] != 0) {
            md.AppendLine("本次仅有早期版本的片段点评，无法据此概括整场对话。");
            return;
        }
        string focus = Text(overview["focus"]), quote = Text(overview["quote"]), detail = Text(overview["detail"]);
        md.AppendLine("GPT-6.3 Astra 分析的录音拼接后约 "
            + Number(overview["seconds"]).ToString("0.0", Inv) + " 秒。").AppendLine();
        md.AppendLine((focus.Length > 0 ? "**" + focus + "**　" : "") + Text(overview["tip"]));
        if (quote.Length > 0) md.AppendLine().AppendLine("原声示例　“" + quote + "”");
        if (detail.Length > 0) md.AppendLine().AppendLine("**听感与建议**　" + detail);
    }

    static void SoloDetails(StringBuilder md, List<Row> reviews)
    {
        md.AppendLine().AppendLine("## 逐段点评");
        int index = 0;
        foreach (var r in reviews) {
            md.AppendLine().AppendLine("### 第 " + (++index) + " 段　·　" + Time((int)r["ms"] / 1000) + "　·　"
                + Number(r["seconds"]).ToString("0.0", Inv) + " 秒　" + Text(r["focus"]));
            string[] keys = { "heard", "quote", "tip", "detail", "drill" };
            string[] labels = { "原声转写", "关注词句", "建议", "听感与自检", "跟读句" };
            for (int i = 0; i < keys.Length; i++) {
                string text = Text(r[keys[i]]);
                if (text.Length > 0) md.AppendLine().AppendLine("**" + labels[i] + "**　" + text);
            }
        }
    }

    static string Markdown(Row record)
    {
        var lines = ((object[])record["lines"]).Cast<Row>().OrderBy(l => (int)l["ms"]).ToList();
        bool live = (string)record["mode"] == "live";
        var reviews = ((object[])record["reviews"]).Cast<Row>().ToList();
        if (!live) reviews = reviews.OrderBy(r => (int)r["ms"]).ToList();
        var md = new StringBuilder();
        md.AppendLine("# 英语口语练习记录").AppendLine();
        if (!(bool)record["final"]) md.AppendLine("> 未完成 · 这是最近一次自动保存的内容，后续对话可能缺失。").AppendLine();
        md.AppendLine(Started(record).ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss zzz", Inv)
            + "　·　" + (live ? "实时对话" : "独立跟练") + "　·　" + Time((int)record["duration"]));
        md.AppendLine().AppendLine("练习主题　" + Text(record["scene"]));
        md.AppendLine().AppendLine((live ? "陪练音色　" : "发音参考　") + Text(record["voice"])
            + (live ? "　·　语速　" + Text(record["pace"]) : ""));
        md.AppendLine().AppendLine("## 本次小结").AppendLine();
        int learner = lines.Count(l => (string)l["role"] == "user");
        md.AppendLine("学习者字幕 " + learner + " 条，" + (live
            ? "陪练字幕 " + (lines.Count - learner) + " 条。"
            : "收到原声点评 " + reviews.Count + " 段，已跳过 " + record["skipped"] + " 段。"));
        if (!Meaningful(record)) md.AppendLine().AppendLine("本次没有可供复盘的学习者字幕或点评。");
        if (live) LiveOverview(md, record, reviews);
        else if (reviews.Count > 0) {
            md.AppendLine().AppendLine("## 发音重点").AppendLine();
            foreach (var group in reviews.GroupBy(r => Text(r["focus"])).OrderByDescending(g => g.Count())) {
                var example = group.First();
                string quote = Text(example["quote"]);
                md.AppendLine("- **" + (group.Key == "" ? "发音" : group.Key) + "** · " + group.Count()
                    + " 段　" + (quote == "" ? "" : "“" + quote + "”　") + Text(example["tip"]));
            }
            var drills = reviews.Select(r => Text(r["drill"])).Where(d => d.Length > 0).Distinct().Take(3).ToList();
            if (drills.Count > 0) {
                md.AppendLine().AppendLine("## 下次复练").AppendLine();
                md.AppendLine("先慢读一遍，留意上面的发音提示，再用自然语速说一遍。").AppendLine();
                foreach (var drill in drills) md.AppendLine("- " + drill);
            }
        }
        md.AppendLine().AppendLine("## 对话转写").AppendLine();
        if (lines.Count == 0) md.AppendLine(live ? "未收到实时字幕。" : "独立跟练没有实时对话，原声转写见逐段点评。");
        foreach (var line in lines)
            md.AppendLine("- " + Time((int)line["ms"] / 1000)
                + ((string)line["role"] == "user" ? "　**你**　" : "　**陪练**　") + Text(line["text"]));
        if (!live && reviews.Count > 0) SoloDetails(md, reviews);
        md.AppendLine().AppendLine("## 用量与局限").AppendLine();
        if (live) md.AppendLine("- GPT-Live 1.1 已报告 " + Number(record["liveSeconds"]).ToString("0.##", Inv)
            + " 秒" + ((bool)record["unconfirmed"] ? "，最终用量未确认。" : "。"));
        md.AppendLine("- GPT-6.3 Astra 已返回的点评共计输入 " + reviews.Sum(r => (long)(int)r["inputTokens"])
            + "、输出 " + reviews.Sum(r => (long)(int)r["outputTokens"]) + " token。最终费用以 OpenAI 账单为准。");
        md.AppendLine("- 本记录不含录音。字幕和原声转写可能有遗漏或误识，不能据此推断实际发音。");
        md.AppendLine(live
            ? "- 只依据能辨认的学习者原声判断发音。拼接处的停顿不能代表实际语速和节奏。样本较短、噪声或回声都可能影响判断。"
            : "- 原声点评只针对当时送达的片段。分段、噪声和回声可能影响判断，提示频次不代表错误次数。");
        return md.ToString();
    }
}
