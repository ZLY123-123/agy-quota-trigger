using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Windows.Forms;

static class QuotaTray {
    static string node;
    static string script;

    static Process StartNode(string option, bool capture) {
        var start = new ProcessStartInfo(node, "\"" + script + "\" " + option) {
            UseShellExecute = false, CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(script),
            RedirectStandardInput = true, RedirectStandardOutput = capture
        };
        if (capture) start.StandardOutputEncoding = Encoding.UTF8;
        return Process.Start(start);
    }

    static void Dashboard() {
        using (var form = new Form())
        using (var reader = StartNode("--panel", true)) {
            form.Text = "AGY Quota Trigger Status";
            form.StartPosition = FormStartPosition.CenterScreen;
            form.ClientSize = new Size(680, 370);
            form.MinimumSize = new Size(480, 300);
            form.Font = new Font("Microsoft YaHei UI", 10);
            form.BackColor = Color.White;
            var label = new TextBox { Dock = DockStyle.Fill, ReadOnly = true, Multiline = true,
                BorderStyle = BorderStyle.None, ScrollBars = ScrollBars.Vertical, BackColor = Color.White,
                Text = "正在读取本机状态…" };
            form.Padding = new Padding(22);
            form.Controls.Add(label);
            form.Controls.Add(new Label { Dock = DockStyle.Bottom, Height = 30,
                ForeColor = Color.Teal, Text = "每 5 秒刷新 · 关闭此窗口后，后台继续检测" });
            form.Shown += delegate {
                reader.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                    if (e.Data == null || form.IsDisposed) return;
                    string text = Encoding.UTF8.GetString(Convert.FromBase64String(e.Data));
                    try { form.BeginInvoke((Action)delegate {
                        if (label.Text != text) label.Text = text;
                    }); } catch (InvalidOperationException) {}
                };
                reader.BeginOutputReadLine();
            };
            Application.Run(form);
            reader.StandardInput.Close();
        }
    }

    [STAThread]
    static int Main(string[] args) {
        if (args.Length < 2) return 2;
        node = args[0];
        script = args[1];
        Application.EnableVisualStyles();
        if (args.Length == 3 && args[2] == "--status") { Dashboard(); return 0; }
        using (var worker = StartNode("--tray", false))
        using (var icon = new NotifyIcon())
        using (var menu = new ContextMenuStrip())
        using (var timer = new Timer { Interval = 500 }) {
            EventHandler show = delegate {
                Process.Start(Application.ExecutablePath, "\"" + node + "\" \"" + script + "\" --status");
            };
            menu.Items.Add("查看额度状态", null, show);
            menu.Items.Add("打开日志目录", null, delegate {
                var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    @".gemini\antigravity\sidecar_data\agy-quota-timer\watcher\logs");
                if (Directory.Exists(dir)) Process.Start("explorer.exe", "\"" + dir + "\"");
            });
            menu.Items.Add("退出后台（下次登录自启）", null, delegate {
                worker.StandardInput.Close();
                Application.ExitThread();
            });
            icon.Icon = SystemIcons.Application;
            icon.Text = "AGY Quota Trigger · 双击查看额度";
            icon.ContextMenuStrip = menu;
            icon.DoubleClick += show;
            icon.Visible = true;
            timer.Tick += delegate { if (worker.HasExited) Application.ExitThread(); };
            timer.Start();
            Application.Run();
            icon.Visible = false;
            return worker.HasExited ? worker.ExitCode : 0;
        }
    }
}
