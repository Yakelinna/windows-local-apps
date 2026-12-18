using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Timer = System.Windows.Forms.Timer;

[assembly: AssemblyTitle("声伴 · 口语与唱歌练习")]
[assembly: AssemblyProduct("SpeakEasy")]
[assembly: AssemblyVersion("1.4.0.0")]

internal static class Desktop
{
    [STAThread]
    static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        ServicePointManager.DefaultConnectionLimit = 8;
        ThreadPool.SetMinThreads(16, 16);
        try {
            string key = Environment.GetEnvironmentVariable("OPENAI_API_KEY");
            Environment.SetEnvironmentVariable("OPENAI_API_KEY", null, EnvironmentVariableTarget.Process);
            using (var server = new Server(key))
            using (var tray = new NotifyIcon())
            using (var menu = new ContextMenuStrip())
            using (var timer = new Timer { Interval = 2000 })
            {
                server.Library=new MusicLibrary(Path.Combine(Environment.GetFolderPath(
                    Environment.SpecialFolder.LocalApplicationData),"SpeakEasy"),PickMusic,new TrackLookup());
                tray.Text = "声伴 · 口语与唱歌练习";
                tray.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                menu.Items.Add("退出声伴并清除临时密钥", null, (s,e) => Application.Exit());
                tray.ContextMenuStrip = menu;
                tray.Visible = true;
                timer.Tick += (s,e) => { if (server.Expired) Application.Exit(); };
                timer.Start();
                Launch(server.Address);
                Application.Run();
                tray.Visible = false;
            }
        } catch (Exception) {
            MessageBox.Show("无法启动本地服务或打开浏览器。请确认已安装 Edge 或 Chrome，并允许访问本机回环地址。",
                            "声伴", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    static string PickMusic()
    {
        string result=null;
        bool failed=false;
        var thread=new Thread(() => {
            try {
                using(var owner=new Form {TopMost=true,ShowInTaskbar=false,Opacity=0,StartPosition=FormStartPosition.CenterScreen})
                using(var dialog=new FolderBrowserDialog {
                    Description="选择音乐文件夹，声伴会扫描其中的歌曲和子文件夹。",ShowNewFolderButton=false,
                    SelectedPath=Environment.GetFolderPath(Environment.SpecialFolder.MyMusic)}) {
                    owner.Show();
                    if(dialog.ShowDialog(owner)==DialogResult.OK)result=dialog.SelectedPath;
                }
            }catch(Exception){failed=true;}
        }) { IsBackground=true };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();thread.Join();
        if(failed)throw new InvalidOperationException();
        return result;
    }

    static void Launch(string url)
    {
        var folders = new[] { Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.ProgramFiles,
                              Environment.SpecialFolder.LocalApplicationData };
        foreach (string exe in new[]{ @"Microsoft\Edge\Application\msedge.exe", @"Google\Chrome\Application\chrome.exe" })
        foreach (var folder in folders) {
            var path = Path.Combine(Environment.GetFolderPath(folder), exe);
            if (!File.Exists(path)) continue;
            try {
                Process.Start(new ProcessStartInfo {
                    FileName = path, Arguments = "--app=" + url + " --window-size=1150,800",
                    UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(path)
                });
                return;
            } catch (System.ComponentModel.Win32Exception) { }
        }
        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
    }
}
