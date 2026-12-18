using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;

internal static class CodexQueue
{
    const string Family = "OpenAI.Codex_2p2nqsd0c76g0";
    const int BufferTooSmall = 122;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetPackagesByPackageFamily(string family, ref int count,
        [Out] IntPtr[] names, ref int chars, IntPtr buffer);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetPackagePathByFullName(string name, ref int chars, StringBuilder path);

    // Resolve the official package registered to this user, even when the app
    // was launched from Explorer. Never look for codex.exe in the project or PATH.
    internal static string Find()
    {
        try {
            int count = 0, chars = 0;
            if (GetPackagesByPackageFamily(Family, ref count, null, ref chars, IntPtr.Zero)
                    != BufferTooSmall || count <= 0 || chars <= 0) return null;
            var names = new IntPtr[count];
            IntPtr buffer = Marshal.AllocHGlobal(checked(chars * 2));
            try {
                if (GetPackagesByPackageFamily(Family, ref count, names, ref chars, buffer) != 0)
                    return null;
                for (int i = 0; i < count; i++) {
                    string name = Marshal.PtrToStringUni(names[i]);
                    int size = 0;
                    if (GetPackagePathByFullName(name, ref size, null) != BufferTooSmall) continue;
                    var path = new StringBuilder(size);
                    if (GetPackagePathByFullName(name, ref size, path) != 0) continue;
                    string cli = Path.Combine(path.ToString(), @"app\resources\codex.exe");
                    if (File.Exists(cli)) return cli;
                }
            } finally { Marshal.FreeHGlobal(buffer); }
        } catch (Exception) { /* Optional integration. Local practice remains available. */ }
        return null;
    }

    // .NET Framework has no ArgumentList. Escape runs of backslashes before
    // literal quotes and before the closing quote for Windows argv parsing.
    static string Quote(string value)
    {
        var text = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            text.Append('\\', c == '"' ? 2 * slashes + 1 : slashes);
            text.Append(c);
            slashes = 0;
        }
        return text.Append('\\', 2 * slashes).Append('"').ToString();
    }

    // exe is supplied by Find(). The prompt contains only the app's fixed
    // instructions and report path. Never log arguments, stdout or stderr.
    internal static string Enqueue(string exe, string threadId, string workingDir, string prompt)
    {
        Guid id;
        if (!Guid.TryParseExact(threadId, "D", out id) || id == Guid.Empty || threadId.Length != 36
            || String.IsNullOrWhiteSpace(prompt) || prompt[0] == '-' || prompt.IndexOf('\0') >= 0
            || !File.Exists(exe) || !Directory.Exists(workingDir)) return "failed";
        bool started = false;
        try {
            if (!String.Equals(exe, Path.GetFullPath(exe), StringComparison.OrdinalIgnoreCase)
                || !exe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return "failed";
            var info = new ProcessStartInfo {
                FileName = exe, WorkingDirectory = workingDir,
                Arguments = "queue --thread " + id.ToString("D") + " --message " + Quote(prompt) + " --resume",
                UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            info.EnvironmentVariables.Remove("OPENAI_API_KEY");
            using (var child = new Process { StartInfo = info }) {
                var output = new TaskCompletionSource<bool>();
                var error = new TaskCompletionSource<bool>();
                bool confirmed = false, waiting = false;
                child.OutputDataReceived += (sender, e) => {
                    if (e.Data == null) output.TrySetResult(true);
                    else if (e.Data.StartsWith("Queued message ", StringComparison.OrdinalIgnoreCase)
                        && e.Data.IndexOf("for thread " + id, StringComparison.OrdinalIgnoreCase) >= 0)
                        confirmed = true;
                };
                child.ErrorDataReceived += (sender, e) => {
                    if (e.Data == null) error.TrySetResult(true);
                    else if (e.Data.IndexOf("message was queued, but could not resume thread " + id,
                        StringComparison.OrdinalIgnoreCase) >= 0) waiting = true;
                };
                started = child.Start();
                if (!started) return "failed";
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                child.StandardInput.Close();
                if (!child.WaitForExit(15000)) {
                    try { child.Kill(); } catch (Exception) { }
                    return "unknown";
                }
                // Process exit can precede the last pipe callback. A descendant
                // holding the pipe open must not block shutdown indefinitely.
                if (!Task.WaitAll(new Task[] { output.Task, error.Task }, 1500)) return "unknown";
                if (waiting) return "waiting";
                if (confirmed) return "queued";
                return child.ExitCode == 1 || child.ExitCode == 2 ? "failed" : "unknown";
            }
        } catch (Exception) {
            return started ? "unknown" : "failed";
        }
    }
}
