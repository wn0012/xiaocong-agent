using System;
using System.Threading;
using System.Windows.Forms;

namespace XiaocongCompanion;

internal static class Program
{
    private const string MutexName = "XiaocongCompanionSingleInstance";

    [STAThread]
    private static void Main()
    {
        using var mutex = new Mutex(true, MutexName, out bool createdNew);
        if (!createdNew)
        {
            IntPtr existing = NativeWin32.FindWindow(null, "小丛");
            if (existing != IntPtr.Zero)
            {
                NativeWin32.ShowWindow(existing, NativeWin32.SW_RESTORE);
                NativeWin32.SetForegroundWindow(existing);
            }
            return;
        }

        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm());
    }
}
