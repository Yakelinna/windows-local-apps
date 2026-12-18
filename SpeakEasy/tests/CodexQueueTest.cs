using System;
using System.IO;
using System.Reflection;
using System.Threading;

// Compile this file together with src\CodexQueue.cs. The only child executable
// used in this test is this assembly, never the installed Codex CLI.
internal static class CodexQueueTest
{
    const string ThreadId = "80000000-aaaa-7777-8888-111111111111";
    const string Message = "请查看 \"练习 报告\"，请勿重发。\r\n路径 .\\打卡\\\"日报\".json & | %PATH% 🍵 \\\\";
    const string Mode = "SPEAKEASY_QUEUE_TEST_MODE";
    const string Cwd = "SPEAKEASY_QUEUE_TEST_CWD";
    static int checks;

    static int Mock(string[] args)
    {
        if (args.Length != 6 || args[0] != "queue" || args[1] != "--thread" || args[2] != ThreadId
            || args[3] != "--message" || args[4] != Message || args[5] != "--resume"
            || Environment.GetEnvironmentVariable("OPENAI_API_KEY") != null
            || Environment.CurrentDirectory != Environment.GetEnvironmentVariable(Cwd)
            || !Console.IsInputRedirected || Console.In.Read() != -1)
            return 99;

        switch (Environment.GetEnvironmentVariable(Mode)) {
            case "reject": Console.Error.WriteLine("Error: no active session found"); return 1;
            case "ambiguous": return 0;
            case "crash": return 101;
            case "timeout": Thread.Sleep(30000); return 0;
            case "resume":
                Console.Error.WriteLine("Warning: message was queued, but could not resume thread "
                    + ThreadId + ": start a local daemon or specify a server with --remote");
                break;
            case "full":
                for (int i = 0; i < 256; i++) {
                    Console.Out.WriteLine(new string('x', 1024));
                    Console.Error.WriteLine(new string('y', 1024));
                }
                Console.Error.WriteLine("WARNING: failed to clean up stale arg0 temp dirs");
                break;
            default: return 98;
        }
        Console.WriteLine("Queued message 123 for thread " + ThreadId + ".");
        return 0;
    }

    static void Check(bool ok, string test)
    {
        if (!ok) throw new Exception("Failed: " + test);
        checks++;
    }

    static int Main(string[] args)
    {
        if (args.Length > 0) return Mock(args);
        Environment.SetEnvironmentVariable("OPENAI_API_KEY", "fake-secret-for-test-process-only");
        var self = Assembly.GetExecutingAssembly().Location;
        var cwd = Environment.CurrentDirectory;
        Environment.SetEnvironmentVariable(Cwd, cwd);
        var installed = CodexQueue.Find();
        Console.WriteLine("Installed CLI (checked only): " + (installed ?? "not found"));

        foreach (var id in new[] { null, "", "English Reports", ThreadId + " ", Guid.Empty.ToString(),
                                   ThreadId + " --remote something", "{" + ThreadId + "}" })
            Check(CodexQueue.Enqueue(self, id, cwd, Message) == "failed", "reject non-UUID target");
        foreach (var invalid in new[] { null, "", "--help", "bad\0input" })
            Check(CodexQueue.Enqueue(self, ThreadId, cwd, invalid) == "failed", "reject invalid prompt");
        Check(CodexQueue.Enqueue(null, ThreadId, cwd, Message) == "failed", "missing CLI");
        Check(CodexQueue.Enqueue(self, ThreadId, null, Message) == "failed", "missing working directory");
        foreach (var pair in new[] { "full:queued", "resume:waiting", "reject:failed",
                                    "crash:unknown", "ambiguous:unknown", "timeout:unknown" }) {
            var parts = pair.Split(':');
            Environment.SetEnvironmentVariable(Mode, parts[0]);
            var status = CodexQueue.Enqueue(self, ThreadId.ToUpperInvariant(), cwd, Message);
            Check(status == parts[1], parts[0] + " produced " + status);
        }
        Check(Environment.GetEnvironmentVariable("OPENAI_API_KEY") == "fake-secret-for-test-process-only",
              "parent environment unchanged");
        Console.WriteLine("{0} mock assertions passed", checks);
        Check(!String.IsNullOrEmpty(installed) && File.Exists(installed)
            && installed.EndsWith(@"\app\resources\codex.exe", StringComparison.OrdinalIgnoreCase),
            "installed package resolution");
        return 0;
    }
}
