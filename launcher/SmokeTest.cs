using System;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Diagnostics;

static class SmokeTest
{
    [STAThread]
    static void Main(string[] args)
    {
        ProcessStartInfo selected = null;
        var app = new Launcher(Path.GetFullPath(args[0]), info=>selected=info);
        var panel = (FrameworkElement)app.Window.Content;
        panel.Measure(new Size(475,Double.PositiveInfinity));
        panel.Arrange(new Rect(0,0,475,panel.DesiredSize.Height));
        panel.UpdateLayout();
        var shot = new RenderTargetBitmap(475,(int)panel.DesiredSize.Height,96,96,PixelFormats.Pbgra32);
        var visual = new DrawingVisual();
        using (var paint = visual.RenderOpen())
            paint.DrawRectangle(new VisualBrush(panel),null,new Rect(22,20,panel.ActualWidth,panel.ActualHeight));
        shot.Render(visual);
        var png = new PngBitmapEncoder();
        png.Frames.Add(BitmapFrame.Create(shot));
        using (var output=File.Create(args[1])) png.Save(output);
        foreach(string id in new[]{"Voice","Reader","Folder"}) {
            selected = null;
            var button = (Button)app.Window.FindName(id);
            button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            if (selected == null) throw new Exception(id);
            Console.WriteLine(id + " -> " + selected.FileName);
            if (id == "Folder") {
                if(!Directory.Exists(selected.FileName)) throw new Exception("Bad folder");
            } else {
                if(!File.Exists(selected.FileName) || Path.GetDirectoryName(selected.FileName)!=selected.WorkingDirectory ||
                    Path.GetFileName(selected.FileName)!=(id=="Voice"?"声伴.exe":"页间.exe") || button.IsEnabled)
                    throw new Exception("Bad app command");
            }
        }
        app.Window.Close();
    }
}
