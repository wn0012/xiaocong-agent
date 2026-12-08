using System;
using System.Drawing;
using System.Drawing.Drawing2D;

namespace XiaocongCompanion;

internal static class AppIcon
{
    public static Icon CreateAppIcon()
    {
        using var bmp = new Bitmap(64, 64);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);

            using var bgBrush = new LinearGradientBrush(
                new Rectangle(2, 2, 60, 60),
                Color.FromArgb(255, 22, 32, 52),
                Color.FromArgb(255, 13, 18, 28),
                45f);
            using var path = RoundedRect(new Rectangle(2, 2, 60, 60), 16);
            g.FillPath(bgBrush, path);

            using var borderPen = new Pen(Color.FromArgb(200, 93, 169, 255), 2.2f);
            g.DrawPath(borderPen, path);

            using var glowBrush = new SolidBrush(Color.FromArgb(80, 93, 169, 255));
            g.FillEllipse(glowBrush, 14, 14, 36, 36);

            using var coreBrush = new LinearGradientBrush(
                new Rectangle(18, 18, 28, 28),
                Color.FromArgb(255, 132, 206, 255),
                Color.FromArgb(255, 93, 169, 255),
                45f);
            g.FillEllipse(coreBrush, 18, 18, 28, 28);

            using var dotBrush = new SolidBrush(Color.FromArgb(245, 255, 214, 140));
            g.FillEllipse(dotBrush, 41, 15, 10, 10);
        }
        IntPtr hIcon = bmp.GetHicon();
        try
        {
            using var tmp = Icon.FromHandle(hIcon);
            return (Icon)tmp.Clone();
        }
        finally
        {
            NativeWin32.DestroyIcon(hIcon);
        }
    }

    private static GraphicsPath RoundedRect(Rectangle bounds, int radius)
    {
        int d = radius * 2;
        var path = new GraphicsPath();
        path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
        path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
        path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
        path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }
}
