using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

[assembly: AssemblyTitle("我的应用")]
[assembly: AssemblyProduct("我的应用")]
[assembly: AssemblyVersion("1.1.0.0")]

internal sealed class Launcher
{
    readonly string root;
    readonly Action<ProcessStartInfo> start;
    readonly Button voice, reader;
    public readonly Window Window;

    internal Launcher(string root, Action<ProcessStartInfo> start)
    {
        this.root = root;
        this.start = start;
        var app = Assembly.GetExecutingAssembly();
        using (var xaml = app.GetManifestResourceStream("Window.xaml"))
            Window = (Window)XamlReader.Load(xaml);
        using (var ico = app.GetManifestResourceStream("App.ico"))
            Window.Icon = new IconBitmapDecoder(ico, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad).Frames[2];
        voice = (Button)Window.FindName("Voice");
        reader = (Button)Window.FindName("Reader");
        voice.Click += (s,e) => Open(voice, @"SpeakEasy\声伴.exe");
        reader.Click += (s,e) => Open(reader, @"epub-reader\页间.exe");
        ((Button)Window.FindName("Folder")).Click += (s,e) => {
            try { start(new ProcessStartInfo(root) { UseShellExecute = true, Verb = "open" }); }
            catch (Exception ex) { Error(root, ex); }
        };
        Window.PreviewKeyDown += (s,e) => {
            if (Keyboard.Modifiers != ModifierKeys.None || e.IsRepeat) return;
            if (e.Key == Key.Escape) { Window.Close(); return; }
            var target = e.Key == Key.D1 || e.Key == Key.NumPad1 ? voice :
                         e.Key == Key.D2 || e.Key == Key.NumPad2 ? reader : null;
            if (target == null) return;
            e.Handled = true;
            if (target.IsEnabled) target.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        };
    }

    void Open(Button tile, string relative)
    {
        if (!tile.IsEnabled) return;
        string path = Path.Combine(root,relative);
        try {
            if (!File.Exists(path)) throw new FileNotFoundException("应用文件找不到了，请检查它是否被移动。");
            var info = new ProcessStartInfo(path) {
                UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(path)
            };
            if (tile == reader) info.EnvironmentVariables.Remove("OPENAI_API_KEY");
            start(info);
            tile.IsEnabled = false;
            var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1.35) };
            timer.Tick += (sender,e) => { timer.Stop(); tile.IsEnabled = true; };
            timer.Start();
        }
        catch (Exception ex) { Error(path, ex); }
    }

    void Error(string path, Exception ex)
    {
        MessageBox.Show(Window, ex.Message + "\n\n" + path, "无法打开", MessageBoxButton.OK, MessageBoxImage.Warning);
    }

    [STAThread]
    static void Main()
    {
        try {
            var app = new Application();
            var launcher = new Launcher(AppDomain.CurrentDomain.BaseDirectory, info => {
                var p = Process.Start(info);
                if (p != null) p.Dispose();
            });
            app.Run(launcher.Window);
        } catch (Exception ex) {
            MessageBox.Show(ex.GetBaseException().Message, "我的应用", MessageBoxButton.OK, MessageBoxImage.Error);
        }
    }
}
