using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Web;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("页间")]
[assembly: AssemblyProduct("页间 EPUB 阅读器")]
[assembly: AssemblyDescription("本地 EPUB 阅读器")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace Yejian
{
    internal static class Program
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr LoadLibraryEx(string fileName, IntPtr reserved, uint flags);

        [STAThread]
        private static void Main()
        {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            try
            {
                string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
                if (String.IsNullOrWhiteSpace(local) || !Path.IsPathRooted(local))
                    local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string dataDirectory = Path.Combine(local, "Yejian");
                Directory.CreateDirectory(dataDirectory);

                AppDomain.CurrentDomain.AssemblyResolve += ResolveBundledAssembly;
                LoadWebViewRuntimeLoader(dataDirectory);
                RunReader(dataDirectory);
            }
            catch (Exception exception)
            {
                MessageBox.Show("页间无法启动。\n\n" + exception.Message, "页间", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private static void RunReader(string dataDirectory)
        {
            Application.Run(new ReaderWindow(dataDirectory));
        }

        internal static Stream OpenAsset(string name)
        {
            Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
            if (stream == null) throw new InvalidOperationException("应用文件缺失：" + name);
            return stream;
        }

        internal static string ReadTextAsset(string name)
        {
            using (var reader = new StreamReader(OpenAsset(name), Encoding.UTF8))
                return reader.ReadToEnd();
        }

        private static Assembly ResolveBundledAssembly(object sender, ResolveEventArgs args)
        {
            string name = new AssemblyName(args.Name).Name;
            if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
            using (var stream = OpenAsset(name + ".dll"))
            using (var bytes = new MemoryStream())
            {
                stream.CopyTo(bytes);
                return Assembly.Load(bytes.ToArray());
            }
        }

        private static void LoadWebViewRuntimeLoader(string dataDirectory)
        {
            byte[] file;
            using (var stream = OpenAsset("WebView2Loader.dll"))
            using (var bytes = new MemoryStream())
            {
                stream.CopyTo(bytes);
                file = bytes.ToArray();
            }

            string fingerprint;
            using (var hash = SHA256.Create())
                fingerprint = BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "").ToLowerInvariant();

            string directory = Path.Combine(dataDirectory, "Runtime", fingerprint.Substring(0, 32));
            Directory.CreateDirectory(directory);
            string loader = Path.Combine(directory, "WebView2Loader.dll");
            if (!File.Exists(loader))
            {
                string temporary = Path.Combine(directory, Guid.NewGuid().ToString("N") + ".tmp");
                try
                {
                    File.WriteAllBytes(temporary, file);
                    try { File.Move(temporary, loader); }
                    catch (IOException) { if (!File.Exists(loader)) throw; }
                }
                finally { File.Delete(temporary); }
            }

            using (var hash = SHA256.Create())
            using (var stream = File.OpenRead(loader))
            {
                string actual = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                if (actual != fingerprint) throw new IOException("应用运行组件已损坏。请从此位置删除该组件后重试：\n" + loader);
            }

            const uint searchDllDirectory = 0x00000100;
            const uint searchDefaultDirectories = 0x00001000;
            if (LoadLibraryEx(loader, IntPtr.Zero, searchDllDirectory | searchDefaultDirectories) == IntPtr.Zero)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "无法加载应用的 WebView2 组件。");
        }
    }

    internal sealed class ReaderWindow : Form
    {
        private const string AppOrigin = "https://yejian.invalid";
        private const string StartPage = AppOrigin + "/index.html";
        private const string Policy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
        private const int MaximumBookRead = 48 * 1024 * 1024;
        private static readonly DateTime UnixEpoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        private static readonly Dictionary<string, string> AssetTypes = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "/index.html", "text/html; charset=utf-8" },
            { "/styles.css", "text/css; charset=utf-8" },
            { "/epub.js", "text/javascript; charset=utf-8" },
            { "/library.js", "text/javascript; charset=utf-8" },
            { "/reader.js", "text/javascript; charset=utf-8" }
        };

        private readonly DesktopShelf shelf;
        private readonly string profile;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue };
        private readonly WebView2 webView;
        private readonly Label loading;
        private CoreWebView2Environment environment;
        private ShelfSnapshot current;
        private bool shelfBusy;

        internal ReaderWindow(string dataDirectory)
        {
            shelf = new DesktopShelf(dataDirectory);
            profile = Path.Combine(dataDirectory, "WebView2");
            Text = "页间 · EPUB 阅读器";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            StartPosition = FormStartPosition.CenterScreen;
            MinimumSize = new Size(540, 470);
            Rectangle workArea = Screen.PrimaryScreen.WorkingArea;
            ClientSize = new Size(Math.Min(1230, workArea.Width - 42), Math.Min(800, workArea.Height - 96));
            AutoScaleMode = AutoScaleMode.Dpi;
            BackColor = Color.FromArgb(250, 248, 240);

            webView = new WebView2 { Dock = DockStyle.Fill, Visible = false, DefaultBackgroundColor = BackColor };
            loading = new Label { Dock = DockStyle.Fill, Text = "正在启动页间…", TextAlign = ContentAlignment.MiddleCenter };
            Controls.Add(webView);
            Controls.Add(loading);
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            try
            {
                environment = await CoreWebView2Environment.CreateAsync(null, profile);
                await webView.EnsureCoreWebView2Async(environment);
                if (IsDisposed) return;

                CoreWebView2 core = webView.CoreWebView2;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.IsBuiltInErrorPageEnabled = false;
                core.Settings.AreHostObjectsAllowed = false;
                core.NavigationStarting += (sender, args) =>
                {
                    if (args.Uri != StartPage) args.Cancel = true;
                };
                core.FrameNavigationStarting += (sender, args) => args.Cancel = true;
                core.NewWindowRequested += (sender, args) => args.Handled = true;
                core.DownloadStarting += (sender, args) => { args.Handled = true; args.Cancel = true; };
                core.PermissionRequested += (sender, args) => args.State = CoreWebView2PermissionState.Deny;
                core.AddWebResourceRequestedFilter(AppOrigin + "/*", CoreWebView2WebResourceContext.All,
                    CoreWebView2WebResourceRequestSourceKinds.All);
                core.WebResourceRequested += OnResourceRequested;
                core.WebMessageReceived += OnWebMessageReceived;
                core.NavigationCompleted += (sender, args) =>
                {
                    if (args.IsSuccess)
                    {
                        loading.Visible = false;
                        webView.Visible = true;
                        webView.Focus();
                    }
                    else if (!webView.Visible)
                    {
                        loading.Text = "无法加载阅读界面。请关闭后重新打开页间。";
                    }
                };

                await core.AddScriptToExecuteOnDocumentCreatedAsync(Program.ReadTextAsset("desktop.js"));
                core.Navigate(StartPage);
            }
            catch (WebView2RuntimeNotFoundException)
            {
                loading.Text = "此电脑缺少 Microsoft Edge WebView2 Runtime。\n安装后重新打开页间。";
            }
            catch (Exception exception)
            {
                if (!IsDisposed) loading.Text = "页间无法启动。\n\n" + exception.Message;
            }
        }

        private async void OnResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs args)
        {
            Uri resource;
            if (!Uri.TryCreate(args.Request.Uri, UriKind.Absolute, out resource) ||
                resource.GetLeftPart(UriPartial.Authority) != AppOrigin || args.Request.Method != "GET")
            {
                args.Response = Response(null, 403, "Forbidden", "text/plain");
                return;
            }

            string path = resource.AbsolutePath;
            string contentType;
            if (AssetTypes.TryGetValue(path, out contentType))
            {
                args.Response = Response(Program.OpenAsset(path.Substring(1)), 200, "OK", contentType);
                return;
            }

            ShelfBook book;
            if (path.StartsWith("/book/", StringComparison.Ordinal) && current != null &&
                current.TryGetBook(path.Substring(6), out book))
            {
                using (var deferral = args.GetDeferral())
                {
                    await SendBookRange(args, resource, book);
                }
                return;
            }

            args.Response = Response(null, 404, "Not Found", "text/plain");
        }

        private async Task SendBookRange(CoreWebView2WebResourceRequestedEventArgs args, Uri resource, ShelfBook book)
        {
            var query = HttpUtility.ParseQueryString(resource.Query);
            long start, end, modified;
            if (!Int64.TryParse(query["start"], NumberStyles.None, CultureInfo.InvariantCulture, out start) ||
                !Int64.TryParse(query["end"], NumberStyles.None, CultureInfo.InvariantCulture, out end) ||
                !Int64.TryParse(query["modified"], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out modified) ||
                modified != book.modified || end <= start || end > book.size || end - start > MaximumBookRead)
            {
                args.Response = Response(null, 416, "Range Not Satisfiable", "text/plain");
                return;
            }

            try
            {
                byte[] bytes = await Task.Run(() => ReadBookRange(book, start, (int)(end - start)));
                args.Response = Response(new MemoryStream(bytes, false), 200, "OK", "application/octet-stream");
            }
            catch (Exception error)
            {
                if (!DesktopShelf.IsFileSystemError(error)) throw;
                args.Response = Response(null, 404, "Not Found", "text/plain");
            }
        }

        private static byte[] ReadBookRange(ShelfBook book, long start, int length)
        {
            using (var file = new FileStream(book.FilePath, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
            {
                long modified = (File.GetLastWriteTimeUtc(book.FilePath).Ticks - UnixEpoch.Ticks) / TimeSpan.TicksPerMillisecond;
                if (file.Length != book.size || modified != book.modified) throw new IOException("书籍已更改。");

                file.Position = start;
                var data = new byte[length];
                for (int offset = 0; offset < length;)
                {
                    int read = file.Read(data, offset, length - offset);
                    if (read == 0) throw new EndOfStreamException();
                    offset += read;
                }
                return data;
            }
        }

        private CoreWebView2WebResourceResponse Response(Stream data, int status, string description, string contentType)
        {
            return environment.CreateWebResourceResponse(data, status, description,
                "Content-Type: " + contentType + "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: " + Policy);
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs args)
        {
            if (args.Source != StartPage || IsDisposed) return;
            Dictionary<string, object> request;
            try { request = json.Deserialize<Dictionary<string, object>>(args.WebMessageAsJson); }
            catch (ArgumentException) { return; }

            object id, rawAction;
            if (request == null || !request.TryGetValue("id", out id) || !(id is int) ||
                !request.TryGetValue("action", out rawAction) || !(rawAction is string)) return;

            // Run dialogs after WebView2 has returned from the message callback.
            BeginInvoke(new Action(() => HandleShelfRequest((int)id, (string)rawAction)));
        }

        private async void HandleShelfRequest(int id, string action)
        {
            if (IsDisposed) return;
            if (id == 0 && action == "notices")
            {
                ShowNotices();
                return;
            }
            if (shelfBusy)
            {
                Reply(new { id, error = "书库正在读取，请稍候。" });
                return;
            }

            shelfBusy = true;
            try
            {
                string folder;
                switch (action)
                {
                    case "load":
                        folder = shelf.ReadSavedFolder();
                        break;
                    case "choose":
                        using (var dialog = new FolderBrowserDialog())
                        {
                            dialog.Description = "选择存放 EPUB 电子书的文件夹";
                            dialog.ShowNewFolderButton = false;
                            if (current != null) dialog.SelectedPath = current.FolderPath;
                            folder = dialog.ShowDialog(this) == DialogResult.OK ? dialog.SelectedPath : null;
                        }
                        break;
                    case "refresh":
                        folder = current == null ? shelf.ReadSavedFolder() : current.FolderPath;
                        break;
                    default:
                        Reply(new { id, error = "无法识别这项书库操作。" });
                        return;
                }

                if (folder == null)
                {
                    Reply(new { id, shelf = (ShelfSnapshot)null });
                    return;
                }

                ShelfSnapshot result = await Task.Run(() => shelf.Scan(folder));
                if (IsDisposed) return;
                if (action == "choose") shelf.SaveFolder(result.FolderPath);
                current = result;
                Reply(new { id, shelf = current });
            }
            catch (Exception exception)
            {
                Reply(new { id, error = exception.Message });
            }
            finally { shelfBusy = false; }
        }

        private void ShowNotices()
        {
            using (var dialog = new Form())
            {
                dialog.Text = "页间 · 第三方许可";
                dialog.StartPosition = FormStartPosition.CenterParent;
                dialog.ClientSize = new Size(660, 480);
                dialog.MinimizeBox = false;
                dialog.ShowInTaskbar = false;
                var text = new TextBox
                {
                    Dock = DockStyle.Fill,
                    Multiline = true,
                    ReadOnly = true,
                    ScrollBars = ScrollBars.Vertical,
                    Text = Program.ReadTextAsset("notices.txt")
                };
                var close = new Button { Text = "关闭", Dock = DockStyle.Bottom, DialogResult = DialogResult.Cancel };
                dialog.CancelButton = close;
                dialog.Controls.Add(text);
                dialog.Controls.Add(close);
                dialog.ShowDialog(this);
            }
        }

        private void Reply(object response)
        {
            if (!IsDisposed) webView.CoreWebView2.PostWebMessageAsJson(json.Serialize(response));
        }
    }
}
