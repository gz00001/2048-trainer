// 2048 Trainer: a desktop window that shows the live trainer's progress.
// Build with viewer/build.ps1, which uses the C# compiler that ships with Windows.
// Pass a different trainer URL as the first argument to watch a local or other deploy.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("2048 Trainer")]
[assembly: AssemblyProduct("2048 Trainer")]
[assembly: AssemblyDescription("Shows the live training progress of the 2048 bot.")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace TrainerViewer
{
    static class Program
    {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [STAThread]
        static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            // --snapshot out.png [width height [mouseX mouseY]] renders one frame with live data and exits.
            if (args.Length > 1 && args[0] == "--snapshot")
            {
                int w = args.Length > 3 ? int.Parse(args[2]) : 0, h = args.Length > 3 ? int.Parse(args[3]) : 0;
                int mx = args.Length > 5 ? int.Parse(args[4]) : -1, my = args.Length > 5 ? int.Parse(args[5]) : -1;
                new MainForm(MainForm.DefaultUrl).Snapshot(args[1], w, h, mx, my);
                return;
            }
            string url = args.Length > 0 ? args[0] : MainForm.DefaultUrl;
            Application.Run(new MainForm(url.TrimEnd('/')));
        }
    }

    // Colors match the web dashboard's tokens (web/tokens.css), converted from OKLCH.
    static class Pal
    {
        public static readonly Color Paper = Color.FromArgb(4, 9, 12);
        public static readonly Color Paper2 = Color.FromArgb(9, 16, 21);
        public static readonly Color Paper3 = Color.FromArgb(17, 26, 31);
        public static readonly Color Ink = Color.FromArgb(235, 239, 242);
        public static readonly Color Ink2 = Color.FromArgb(189, 198, 202);
        public static readonly Color Muted = Color.FromArgb(137, 148, 154);
        public static readonly Color Rule = Color.FromArgb(32, 40, 44);
        public static readonly Color Rule2 = Color.FromArgb(48, 57, 63);
        public static readonly Color Accent = Color.FromArgb(188, 240, 83);
        public static readonly Color AccentDim = Color.FromArgb(107, 139, 55);
        public static readonly Color AccentInk = Color.FromArgb(15, 23, 3);
        public static readonly Color Error = Color.FromArgb(244, 124, 112);
        public static readonly Color Lo = Color.FromArgb(59, 80, 98);
        public static readonly Color Mid = Color.FromArgb(134, 163, 179);
    }

    // Reads values out of JavaScriptSerializer's dictionaries without throwing.
    static class J
    {
        public static object Get(object o, params string[] path)
        {
            foreach (string k in path)
            {
                var d = o as Dictionary<string, object>;
                if (d == null || !d.TryGetValue(k, out o)) return null;
            }
            return o;
        }

        public static double Num(object o) { return Num(o, double.NaN); }

        public static double Num(object o, double fallback)
        {
            if (o == null) return fallback;
            try { return Convert.ToDouble(o, CultureInfo.InvariantCulture); }
            catch { return fallback; }
        }

        public static string Str(object o) { return o == null ? "" : Convert.ToString(o, CultureInfo.InvariantCulture); }

        public static object[] Arr(object o)
        {
            var a = o as object[];
            if (a != null) return a;
            var l = o as System.Collections.ArrayList;
            if (l != null) return l.ToArray();
            return new object[0];
        }
    }

    static class F
    {
        static readonly CultureInfo C = CultureInfo.GetCultureInfo("en-US");

        public static string N(double v) { return double.IsNaN(v) ? "–" : Math.Round(v).ToString("N0", C); }

        public static string Big(double v)
        {
            if (double.IsNaN(v)) return "–";
            if (v >= 1e9) return (v / 1e9).ToString("0.0", C) + " billion";
            if (v >= 1e6) return (v / 1e6).ToString("0.0", C) + " million";
            return N(v);
        }

        public static string Pct(double f) { return double.IsNaN(f) ? "–" : Math.Round(f * 100).ToString("0", C) + "%"; }

        public static string Dur(double ms)
        {
            if (ms < 0) ms = 0;
            double sec = ms / 1000;
            if (sec < 60) return Math.Round(sec).ToString(C) + " s";
            double min = sec / 60;
            if (min < 60) return Math.Round(min).ToString(C) + " min";
            int h = (int)(min / 60);
            int m = (int)Math.Round(min - h * 60);
            if (m == 60) { h++; m = 0; }
            return h + " h " + m + " min";
        }

        public static string Axis(double v)
        {
            if (v == 0) return "0";
            if (v >= 1000) return (v / 1000).ToString("0.#", C) + "k";
            return v.ToString("0", C);
        }

        public static string Tile(int exp)
        {
            if (exp <= 0 || exp > 30) return "";
            int v = 1 << exp;
            return v >= 1024 ? (v / 1024) + "k" : v.ToString(C);
        }

        public static string Clock(DateTime utc) { return utc.ToLocalTime().ToString("h:mm tt", C); }

        public static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        public static double NowMs() { return (DateTime.UtcNow - Epoch).TotalMilliseconds; }

        public static DateTime FromMs(double ms) { return Epoch.AddMilliseconds(ms); }
    }

    sealed class MainForm : Form
    {
        public const string DefaultUrl = "https://2048-trainer.smellslikesunshine.workers.dev";

        // The status endpoint is edge-cached for 10 s and each miss costs the trainer one
        // Durable Object request, so poll gently and stop while minimized.
        const int PollMs = 20000;
        const double Target = 31072;
        const double TrainShare = 0.88; // a generation's wall time spent training; the rest is the 128-game test

        readonly string baseUrl;
        readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        readonly AutoResetEvent wake = new AutoResetEvent(false);
        readonly System.Windows.Forms.Timer ticker = new System.Windows.Forms.Timer();
        volatile bool closing, minimized;
        volatile string historyKey;

        Dictionary<string, object> status;
        object[] history = new object[0];
        DateTime fetchedAt = DateTime.MinValue;
        string error;

        float s = 1f;
        Point mouse = new Point(-1, -1);
        string hoverKey = "";
        RectangleF linkRect = RectangleF.Empty;
        RectangleF chartHit = RectangleF.Empty;
        float[] plotXs = new float[0];
        RectangleF recentHit = RectangleF.Empty;
        float recentSlot;
        int recentCount;

        readonly Font fWord, fBadge, fHead, fLabel, fBody, fSmall, fSmallU, fTiny, fBig, fUnit;

        const TextFormatFlags TF = TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine;

        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        public MainForm(string url)
        {
            baseUrl = url;
            Text = "2048 Trainer";
            BackColor = Pal.Paper;
            ForeColor = Pal.Ink;
            DoubleBuffered = true;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);

            fWord = new Font("Segoe UI Semibold", 12f);
            fBadge = new Font("Segoe UI Semibold", 8f);
            fHead = new Font("Segoe UI Light", 20f);
            fLabel = new Font("Segoe UI", 9.5f);
            fBody = new Font("Segoe UI", 10f);
            fSmall = new Font("Segoe UI", 9f);
            fSmallU = new Font("Segoe UI", 9f, FontStyle.Underline);
            fTiny = new Font("Segoe UI", 7.5f);
            fBig = new Font("Segoe UI Light", 26f);
            fUnit = new Font("Segoe UI", 11f);

            using (var g = CreateGraphics()) s = g.DpiX / 96f;
            var wa = Screen.PrimaryScreen.WorkingArea;
            Size = new Size(Math.Min((int)(1240 * s), (int)(wa.Width * 0.94)), Math.Min((int)(880 * s), (int)(wa.Height * 0.94)));
            MinimumSize = new Size(Math.Min((int)(960 * s), wa.Width), Math.Min((int)(700 * s), wa.Height));
            StartPosition = FormStartPosition.CenterScreen;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            KeyPreview = true;

            ticker.Interval = 1000;
            ticker.Tick += delegate { if (!minimized) Invalidate(); };
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int on = 1;
                if (DwmSetWindowAttribute(Handle, 20, ref on, 4) != 0) DwmSetWindowAttribute(Handle, 19, ref on, 4);
                int caption = Pal.Paper.R | (Pal.Paper.G << 8) | (Pal.Paper.B << 16);
                DwmSetWindowAttribute(Handle, 35, ref caption, 4);
            }
            catch { }
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            var t = new Thread(PollLoop);
            t.IsBackground = true;
            t.Name = "poll";
            t.Start();
            ticker.Start();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            closing = true;
            wake.Set();
            ticker.Stop();
            base.OnFormClosing(e);
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            bool m = WindowState == FormWindowState.Minimized;
            if (minimized && !m) wake.Set();
            minimized = m;
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            base.OnKeyDown(e);
            if (e.KeyCode == Keys.F5) wake.Set();
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            mouse = e.Location;
            Cursor = linkRect.Contains(mouse) ? Cursors.Hand : Cursors.Default;
            string k = HoverKey(mouse);
            if (k != hoverKey) { hoverKey = k; Invalidate(); }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            mouse = new Point(-1, -1);
            if (hoverKey != "") { hoverKey = ""; Invalidate(); }
        }

        protected override void OnMouseClick(MouseEventArgs e)
        {
            base.OnMouseClick(e);
            if (e.Button == MouseButtons.Left && linkRect.Contains(e.Location))
            {
                try { Process.Start(baseUrl + "/"); } catch { }
            }
        }

        // ---------------------------------------------------------------- data

        void PollLoop()
        {
            while (!closing)
            {
                if (!minimized) FetchOnce();
                wake.WaitOne(PollMs);
            }
        }

        void FetchOnce()
        {
            try
            {
                var st = json.DeserializeObject(Http(baseUrl + "/api/status")) as Dictionary<string, object>;
                if (st == null) throw new Exception("The trainer sent an unexpected reply.");
                string key = J.Str(J.Get(st, "run", "gen")) + "." + J.Str(J.Get(st, "champion", "gen"));
                object[] hist = null;
                if (key != historyKey) hist = J.Arr(json.DeserializeObject(Http(baseUrl + "/api/history?v=" + key)));
                UI(delegate
                {
                    status = st;
                    if (hist != null) { history = hist; historyKey = key; }
                    fetchedAt = DateTime.UtcNow;
                    error = null;
                    Invalidate();
                });
            }
            catch (Exception ex)
            {
                string msg = ex.Message;
                UI(delegate { error = msg; Invalidate(); });
            }
        }

        static string Http(string url)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Timeout = 15000;
            req.ReadWriteTimeout = 15000;
            req.UserAgent = "2048-trainer-viewer/1.0";
            req.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                return sr.ReadToEnd();
        }

        void UI(MethodInvoker a)
        {
            if (closing || !IsHandleCreated) return;
            try { BeginInvoke(a); }
            catch (InvalidOperationException) { } // also covers ObjectDisposedException while closing
        }

        Size forcedSize = Size.Empty;

        public void Snapshot(string path, int w, int h, int mx, int my)
        {
            var st = json.DeserializeObject(Http(baseUrl + "/api/status")) as Dictionary<string, object>;
            string key = J.Str(J.Get(st, "run", "gen")) + "." + J.Str(J.Get(st, "champion", "gen"));
            history = J.Arr(json.DeserializeObject(Http(baseUrl + "/api/history?v=" + key)));
            status = st;
            fetchedAt = DateTime.UtcNow;
            if (w <= 0 || h <= 0) { w = (int)(1240 * s); h = (int)(840 * s); }
            forcedSize = new Size(w, h);
            mouse = new Point(mx, my);
            using (var bmp = new Bitmap(w, h, System.Drawing.Imaging.PixelFormat.Format24bppRgb))
            {
                bmp.SetResolution(96 * s, 96 * s);
                using (var g = Graphics.FromImage(bmp)) OnPaint(new PaintEventArgs(g, new Rectangle(0, 0, w, h)));
                bmp.Save(path, System.Drawing.Imaging.ImageFormat.Png);
            }
        }

        // Overall progress through the generation: training first, then the 128-game test.
        double GenProgress()
        {
            string phase = J.Str(J.Get(status, "run", "phase"));
            double p = J.Num(J.Get(status, "run", "progress"), 0);
            if (phase == "save") return 1;
            if (phase == "eval") return TrainShare + (1 - TrainShare) * p;
            return TrainShare * p;
        }

        // Rough time left in this generation, from how long the last one took.
        double GenEtaMs()
        {
            int n = history.Length;
            if (n < 2) return double.NaN;
            double a = J.Num(J.Get(history[n - 2], "endedAt")), b = J.Num(J.Get(history[n - 1], "endedAt"));
            if (double.IsNaN(a) || double.IsNaN(b) || b <= a) return double.NaN;
            double left = (1 - GenProgress()) * (b - a) - (DateTime.UtcNow - fetchedAt).TotalMilliseconds;
            return left;
        }

        static DateTime NextMidnightUtc() { return DateTime.UtcNow.Date.AddDays(1); }

        // ---------------------------------------------------------------- drawing helpers

        float S(float v) { return v * s; }

        static Size M(Graphics g, string t, Font f) { return TextRenderer.MeasureText(g, t, f, new Size(int.MaxValue, int.MaxValue), TF); }

        static void T(Graphics g, string t, Font f, Color c, float x, float y)
        {
            TextRenderer.DrawText(g, t, f, new Point((int)Math.Round(x), (int)Math.Round(y)), c, TF);
        }

        static void TR(Graphics g, string t, Font f, Color c, float right, float y) { T(g, t, f, c, right - M(g, t, f).Width, y); }

        static void TC(Graphics g, string t, Font f, Color c, float cx, float y) { T(g, t, f, c, cx - M(g, t, f).Width / 2f, y); }

        static void TE(Graphics g, string t, Font f, Color c, RectangleF r)
        {
            TextRenderer.DrawText(g, t, f, Rectangle.Round(r), c, TF | TextFormatFlags.EndEllipsis);
        }

        static float H(Graphics g, Font f) { return f.GetHeight(g); }

        void Fill(Graphics g, Color c, RectangleF r)
        {
            using (var b = new SolidBrush(c)) g.FillRectangle(b, r);
        }

        void Round(Graphics g, Color c, RectangleF r, float rad)
        {
            using (var path = new GraphicsPath())
            using (var b = new SolidBrush(c))
            {
                float d = rad * 2;
                path.AddArc(r.X, r.Y, d, d, 180, 90);
                path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
                path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
                path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
                path.CloseFigure();
                g.FillPath(b, path);
            }
        }

        // A card: flat panel with hairline corner ticks, like the web dashboard.
        void Card(Graphics g, RectangleF r, string title)
        {
            Fill(g, Pal.Paper2, r);
            var old = g.SmoothingMode;
            g.SmoothingMode = SmoothingMode.None;
            float t = S(9), l = r.Left, tp = r.Top, rt = r.Right - 1, bt = r.Bottom - 1;
            using (var p = new Pen(Pal.Rule2, Math.Max(1f, (float)Math.Floor(s))))
            {
                g.DrawLines(p, new[] { new PointF(l, tp + t), new PointF(l, tp), new PointF(l + t, tp) });
                g.DrawLines(p, new[] { new PointF(rt - t, tp), new PointF(rt, tp), new PointF(rt, tp + t) });
                g.DrawLines(p, new[] { new PointF(rt, bt - t), new PointF(rt, bt), new PointF(rt - t, bt) });
                g.DrawLines(p, new[] { new PointF(l + t, bt), new PointF(l, bt), new PointF(l, bt - t) });
            }
            g.SmoothingMode = old;
            if (title != null) T(g, title, fLabel, Pal.Ink2, r.X + S(16), r.Y + S(13));
        }

        void Bar(Graphics g, float x, float y, float w, float h, double frac, Color fill)
        {
            Fill(g, Pal.Rule, new RectangleF(x, y, w, h));
            if (double.IsNaN(frac)) return;
            float fw = (float)(Math.Max(0, Math.Min(1, frac)) * w);
            if (fw > 0) Fill(g, fill, new RectangleF(x, y, Math.Max(fw, S(2)), h));
        }

        static double NiceStep(double raw)
        {
            if (raw <= 0) return 1;
            double mag = Math.Pow(10, Math.Floor(Math.Log10(raw)));
            double f = raw / mag;
            double n = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
            return n * mag;
        }

        string HoverKey(Point p)
        {
            if (linkRect.Contains(p)) return "link";
            if (chartHit.Contains(p) && plotXs.Length > 0) return "c" + Nearest(plotXs, p.X);
            if (recentHit.Contains(p) && recentSlot > 0)
            {
                int i = (int)((p.X - recentHit.X) / recentSlot);
                if (i >= 0 && i < recentCount) return "r" + i;
            }
            return "";
        }

        static int Nearest(float[] xs, float x)
        {
            int best = 0;
            for (int i = 1; i < xs.Length; i++) if (Math.Abs(xs[i] - x) < Math.Abs(xs[best] - x)) best = i;
            return best;
        }

        // ---------------------------------------------------------------- paint

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            s = g.DpiX / 96f;
            g.Clear(Pal.Paper);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;

            Size cs = forcedSize.IsEmpty ? ClientSize : forcedSize;
            float W = cs.Width, Ht = cs.Height, pad = S(28), gap = S(14);
            float y = S(18);
            DrawTopBar(g, pad, W - pad, y);
            y += S(46);

            if (status == null)
            {
                chartHit = RectangleF.Empty; recentHit = RectangleF.Empty;
                string msg = error == null ? "Connecting to the trainer" : "Can’t reach the trainer. Trying again every 20 seconds.";
                TC(g, msg, fBody, Pal.Ink2, W / 2, Ht / 2 - S(20));
                if (error != null) TC(g, error, fSmall, Pal.Muted, W / 2, Ht / 2 + S(4));
                TC(g, baseUrl, fSmall, Pal.Muted, W / 2, Ht / 2 + S(26));
                return;
            }

            y = DrawHeadline(g, pad, W - pad, y) + S(20);

            float cardH = S(124);
            DrawCards(g, new RectangleF(pad, y, W - 2 * pad, cardH), gap);
            y += cardH + gap;

            float bottom = Ht - S(24);
            float rightW = Math.Min(S(400), (W - 2 * pad) * 0.36f);
            float leftW = W - 2 * pad - gap - rightW;
            float rx = pad + leftW + gap;

            float gamesH = S(156);
            DrawChart(g, new RectangleF(pad, y, leftW, bottom - y - gap - gamesH));
            DrawRecent(g, new RectangleF(pad, bottom - gamesH, leftW, gamesH));

            int reachRows = Math.Max(1, ReachKeys().Count);
            float reachH = S(46 + reachRows * 26 + 8);
            float budgetH = S(258);
            DrawReach(g, new RectangleF(rx, y, rightW, reachH));
            DrawBudget(g, new RectangleF(rx, y + reachH + gap, rightW, budgetH));
            float evY = y + reachH + budgetH + 2 * gap;
            if (bottom - evY >= S(84)) DrawEvents(g, new RectangleF(rx, evY, rightW, bottom - evY));
        }

        void DrawTopBar(Graphics g, float x0, float x1, float y)
        {
            float th = S(24);
            var badge = M(g, "2048", fBadge);
            var tile = new RectangleF(x0, y, badge.Width + S(14), th);
            Round(g, Pal.Accent, tile, S(3));
            T(g, "2048", fBadge, Pal.AccentInk, tile.X + S(7), tile.Y + (th - badge.Height) / 2f);
            var word = M(g, "trainer", fWord);
            T(g, "trainer", fWord, Pal.Ink, tile.Right + S(9), y + (th - word.Height) / 2f - S(1));

            string link = "Open the web dashboard";
            var lsz = M(g, link, fSmall);
            float ly = y + (th - lsz.Height) / 2f;
            linkRect = new RectangleF(x1 - lsz.Width, ly - S(4), lsz.Width, lsz.Height + S(8));
            bool hot = linkRect.Contains(mouse);
            T(g, link, hot ? fSmallU : fSmall, Pal.Accent, x1 - lsz.Width, ly);

            string upd; Color uc = Pal.Muted;
            if (error != null && status != null) { upd = "Can’t reach the trainer, retrying"; uc = Pal.Error; }
            else if (status == null) upd = "";
            else
            {
                double age = F.NowMs() - J.Num(J.Get(status, "now"), F.NowMs());
                upd = age < 1500 ? "Updated just now" : "Updated " + F.Dur(age) + " ago";
            }
            if (upd.Length > 0) TR(g, upd, fSmall, uc, x1 - lsz.Width - S(28), ly);
        }

        float DrawHeadline(Graphics g, float x0, float x1, float y)
        {
            string head, sub;
            Describe(out head, out sub);
            T(g, head, fHead, Pal.Ink, x0 - S(2), y);
            float hh = H(g, fHead);
            float by = y + hh + S(2);
            TE(g, sub, fBody, Pal.Ink2, new RectangleF(x0, by, x1 - x0, H(g, fBody) + S(4)));
            return by + H(g, fBody);
        }

        void Describe(out string head, out string sub)
        {
            string mode = J.Str(J.Get(status, "mode"));
            string phase = J.Str(J.Get(status, "run", "phase"));
            string gen = F.N(J.Num(J.Get(status, "run", "gen")));
            double champ = J.Num(J.Get(status, "champion", "gen"));
            double since = J.Num(J.Get(status, "run", "sinceChampion"), 0);
            double alpha = J.Num(J.Get(status, "run", "alpha"));

            string champLine = double.IsNaN(champ)
                ? "No champion yet. The first generation becomes one when its test finishes."
                : "Gen " + F.N(champ) + " is the champion. A new generation only replaces it by scoring higher on the same 128 test games.";
            if (since > 0 && !double.IsNaN(champ))
                champLine = "Gen " + F.N(champ) + " is still the champion after " + F.N(since) + (since == 1 ? " try" : " tries")
                    + ". The learning rate (now " + alpha.ToString(CultureInfo.InvariantCulture) + ") halves after 4 in a row.";

            switch (mode)
            {
                case "ready":
                    head = phase == "eval" ? "Testing generation " + gen : phase == "save" ? "Saving generation " + gen : "Training generation " + gen;
                    sub = champLine;
                    break;
                case "save":
                    head = "Saving a checkpoint";
                    sub = "Training carries on as soon as the weights are stored.";
                    break;
                case "sleep":
                    head = "Resting until tomorrow";
                    sub = "Today’s budget is used. Training picks up at 00:00 UTC, " + F.Clock(NextMidnightUtc()) + " your time.";
                    break;
                case "paused":
                    head = "Paused";
                    sub = "Training was paused from the admin API. Resume it there to carry on.";
                    break;
                default:
                    head = "Starting up";
                    sub = "The trainer is loading its weights.";
                    break;
            }
        }

        void Stat(Graphics g, RectangleF r, string label, string value, string unit, string sub, Color subColor)
        {
            Card(g, r, label);
            float vx = r.X + S(15), vy = r.Y + S(30);
            T(g, value, fBig, Pal.Ink, vx, vy);
            if (unit != null)
            {
                var vs = M(g, value, fBig);
                T(g, unit, fUnit, Pal.Ink2, vx + vs.Width + S(7), vy + H(g, fBig) - H(g, fUnit) - S(7));
            }
            if (sub != null)
                TE(g, sub, fSmall, subColor, new RectangleF(r.X + S(16), r.Bottom - S(16) - H(g, fSmall), r.Width - S(32), H(g, fSmall) + S(3)));
        }

        void DrawCards(Graphics g, RectangleF r, float gap)
        {
            float w = (r.Width - 3 * gap) / 4;
            var c1 = new RectangleF(r.X, r.Y, w, r.Height);
            var c2 = new RectangleF(r.X + (w + gap), r.Y, w, r.Height);
            var c3 = new RectangleF(r.X + 2 * (w + gap), r.Y, w, r.Height);
            var c4 = new RectangleF(r.X + 3 * (w + gap), r.Y, w, r.Height);

            // Champion
            double cg = J.Num(J.Get(status, "champion", "gen"));
            double avg = J.Num(J.Get(status, "champion", "eval", "avg"));
            string sub = "Average of 128 test games";
            Color subC = Pal.Muted;
            object prev = null;
            for (int i = history.Length - 1; i >= 0; i--)
            {
                double hg = J.Num(J.Get(history[i], "gen"));
                if (hg < cg && J.Get(history[i], "champion") is bool && (bool)J.Get(history[i], "champion")) { prev = history[i]; break; }
            }
            if (prev != null)
            {
                double d = avg - J.Num(J.Get(prev, "eval", "avg"));
                sub = (d >= 0 ? "+" : "") + F.N(d) + " over gen " + F.N(J.Num(J.Get(prev, "gen"))) + ", the champion before it";
                subC = Pal.Accent;
            }
            Stat(g, c1, double.IsNaN(cg) ? "Champion" : "Champion, gen " + F.N(cg), F.N(avg), double.IsNaN(avg) ? null : "points", sub, subC);

            // Current generation
            string phase = J.Str(J.Get(status, "run", "phase"));
            string mode = J.Str(J.Get(status, "mode"));
            double prog = status.ContainsKey("run") && status["run"] != null ? GenProgress() : double.NaN;
            double games = J.Num(J.Get(status, "run", "train", "games"), 0);
            string what = phase == "eval"
                ? "Testing: " + F.N(J.Num(J.Get(status, "run", "progress"), 0) * 128) + " of 128 games"
                : phase == "save" ? "Saving" : "Training: " + F.N(games) + (games == 1 ? " game" : " games") + " so far";
            double eta = GenEtaMs();
            if (mode == "ready" && !double.IsNaN(eta)) what += eta > 30000 ? ", about " + F.Dur(eta) + " left" : ", nearly done";
            if (mode == "sleep") what = "Waiting for tomorrow’s budget";
            Stat(g, c2, "Generation " + F.N(J.Num(J.Get(status, "run", "gen"))), F.Pct(prog), "done", what, Pal.Muted);
            float bx = c2.X + S(16), bw = c2.Width - S(32), by = c2.Bottom - S(16) - H(g, fSmall) - S(12);
            Bar(g, bx, by, bw, S(4), prog, Pal.Accent);
            Fill(g, Pal.Paper2, new RectangleF(bx + (float)(TrainShare * bw), by, Math.Max(1f, (float)Math.Floor(s)), S(4)));

            // Speed
            double mps = J.Num(J.Get(status, "speed", "movesPerSec"));
            double gph = J.Num(J.Get(status, "speed", "gamesPerHour"));
            Stat(g, c3, "Training speed", F.N(mps), "moves/s", F.N(gph) + " training games an hour", Pal.Muted);

            // Totals
            double tg = J.Num(J.Get(status, "run", "totals", "games"));
            double tm = J.Num(J.Get(status, "run", "totals", "moves"));
            Stat(g, c4, "Trained so far", F.N(tg), "games", F.Big(tm) + " moves learned from", Pal.Muted);
        }

        void DrawChart(Graphics g, RectangleF r)
        {
            Card(g, r, "Test score by generation");
            chartHit = RectangleF.Empty;
            plotXs = new float[0];

            float lx = r.Right - S(16), ly = r.Y + S(14);
            lx = Legend(g, lx, ly, "31,072 target", 2);
            lx = Legend(g, lx, ly, "kept the old champion", 1);
            Legend(g, lx, ly, "new champion", 0);

            var plot = new RectangleF(r.X + S(58), r.Y + S(72), r.Width - S(58) - S(24), r.Height - S(72) - S(36));
            if (plot.Height < S(40) || plot.Width < S(80)) return;

            int n = history.Length;
            if (n == 0)
            {
                T(g, "The first generation is still training. Its test score shows up here when it finishes.", fBody, Pal.Muted, r.X + S(16), plot.Y + plot.Height / 2 - S(10));
                return;
            }

            var gens = new double[n];
            var avgs = new double[n];
            var champs = new bool[n];
            double maxV = Target;
            for (int i = 0; i < n; i++)
            {
                gens[i] = J.Num(J.Get(history[i], "gen"));
                avgs[i] = J.Num(J.Get(history[i], "eval", "avg"));
                object c = J.Get(history[i], "champion");
                champs[i] = c is bool && (bool)c;
                if (!double.IsNaN(avgs[i])) maxV = Math.Max(maxV, avgs[i]);
            }
            double step = NiceStep(maxV / 4);
            double top = Math.Ceiling(maxV * 1.06 / step) * step;
            Func<double, float> Y = v => plot.Bottom - (float)(v / top) * plot.Height;
            float slot = plot.Width / n;
            var xs = new float[n];
            for (int i = 0; i < n; i++) xs[i] = plot.Left + slot * (i + 0.5f);

            // Grid and y labels
            var old = g.SmoothingMode;
            g.SmoothingMode = SmoothingMode.None;
            using (var grid = new Pen(Pal.Rule, 1))
            {
                for (double v = 0; v <= top + 1e-6; v += step)
                {
                    float yy = (float)Math.Round(Y(v));
                    g.DrawLine(grid, plot.Left, yy, plot.Right, yy);
                    string lab = F.Axis(v);
                    TR(g, lab, fSmall, Pal.Muted, plot.Left - S(10), yy - H(g, fSmall) / 2);
                }
            }
            g.SmoothingMode = old;

            // The 31,072 target from the original brief
            float ty = Y(Target);
            using (var p = new Pen(Pal.Mid, Math.Max(1f, s)))
            {
                p.DashPattern = new float[] { 4, 4 };
                g.DrawLine(p, plot.Left, ty, plot.Right, ty);
            }

            // Champion staircase: the best score so far, held until it is beaten
            var path = new List<PointF>();
            for (int i = 0; i < n; i++)
            {
                if (!champs[i] || double.IsNaN(avgs[i])) continue;
                float yv = Y(avgs[i]);
                if (path.Count > 0) path.Add(new PointF(xs[i], path[path.Count - 1].Y));
                path.Add(new PointF(xs[i], yv));
            }
            if (path.Count > 0)
            {
                path.Add(new PointF(plot.Right, path[path.Count - 1].Y));
                var poly = new List<PointF>(path);
                poly.Add(new PointF(plot.Right, plot.Bottom));
                poly.Add(new PointF(path[0].X, plot.Bottom));
                using (var b = new SolidBrush(Color.FromArgb(20, Pal.Accent))) g.FillPolygon(b, poly.ToArray());
                if (path.Count > 1)
                    using (var p = new Pen(Pal.Accent, S(2))) { p.LineJoin = LineJoin.Miter; g.DrawLines(p, path.ToArray()); }
            }

            // Hover
            plotXs = xs;
            chartHit = new RectangleF(plot.Left - slot / 2, r.Y + S(36), plot.Width + slot, r.Bottom - r.Y - S(36));
            bool hovering = chartHit.Contains(mouse);
            int hi = hovering ? Nearest(xs, mouse.X) : n - 1;
            if (hovering)
            {
                g.SmoothingMode = SmoothingMode.None;
                using (var p = new Pen(Pal.Rule2, 1)) g.DrawLine(p, (float)Math.Round(xs[hi]), plot.Top, (float)Math.Round(xs[hi]), plot.Bottom);
                g.SmoothingMode = old;
            }

            // Points
            float pr = S(3.5f);
            using (var acc = new SolidBrush(Pal.Accent))
            using (var bg = new SolidBrush(Pal.Paper2))
            using (var ring = new Pen(Pal.Mid, Math.Max(1f, s * 1.2f)))
            {
                for (int i = 0; i < n; i++)
                {
                    if (double.IsNaN(avgs[i])) continue;
                    var c = new RectangleF(xs[i] - pr, Y(avgs[i]) - pr, pr * 2, pr * 2);
                    if (champs[i]) g.FillEllipse(acc, c);
                    else { g.FillEllipse(bg, c); g.DrawEllipse(ring, c); }
                }
                if (!double.IsNaN(avgs[hi]))
                {
                    float rr = S(7);
                    using (var hp = new Pen(champs[hi] ? Pal.Accent : Pal.Mid, Math.Max(1f, s * 1.2f)))
                        g.DrawEllipse(hp, xs[hi] - rr, Y(avgs[hi]) - rr, rr * 2, rr * 2);
                }
            }

            // X labels, thinned so they never collide; the latest generation is always labeled
            int every = Math.Max(1, (int)Math.Ceiling(S(30) / slot));
            for (int i = 0; i < n; i++)
            {
                if ((n - 1 - i) % every != 0 && i != hi) continue;
                if (i != hi && Math.Abs(i - hi) < every && hovering) continue;
                TC(g, F.N(gens[i]), fSmall, i == hi ? Pal.Ink : Pal.Muted, xs[i], plot.Bottom + S(8));
            }

            // Readout for the hovered (or latest) generation
            object h = history[hi];
            double reach = J.Num(J.Get(h, "eval", "reach", "2048"));
            string ro = "Gen " + F.N(gens[hi]) + ": average " + F.N(avgs[hi])
                + ", median " + F.N(J.Num(J.Get(h, "eval", "median")))
                + ", best " + F.N(J.Num(J.Get(h, "eval", "max")))
                + ", 2048 in " + F.Pct(reach) + " of games"
                + (champs[hi] ? ", new champion" : ", kept the old champion");
            TE(g, ro, fSmall, hovering ? Pal.Ink : Pal.Ink2, new RectangleF(r.X + S(16), r.Y + S(40), r.Width - S(32), H(g, fSmall) + S(3)));
        }

        float Legend(Graphics g, float right, float y, string text, int kind)
        {
            var sz = M(g, text, fSmall);
            float x = right - sz.Width;
            T(g, text, fSmall, Pal.Muted, x, y);
            float cy = y + sz.Height / 2f;
            float pr = S(3.5f);
            if (kind == 0)
            {
                using (var b = new SolidBrush(Pal.Accent)) g.FillEllipse(b, x - S(8) - pr * 2, cy - pr, pr * 2, pr * 2);
                return x - S(8) - pr * 2 - S(20);
            }
            if (kind == 1)
            {
                using (var p = new Pen(Pal.Mid, Math.Max(1f, s * 1.2f))) g.DrawEllipse(p, x - S(8) - pr * 2, cy - pr, pr * 2, pr * 2);
                return x - S(8) - pr * 2 - S(20);
            }
            using (var p = new Pen(Pal.Mid, Math.Max(1f, s)))
            {
                p.DashPattern = new float[] { 4, 4 };
                g.DrawLine(p, x - S(30), cy, x - S(8), cy);
            }
            return x - S(30) - S(20);
        }

        List<string> ReachKeys()
        {
            var keys = new List<string>();
            var d = J.Get(status, "champion", "eval", "reach") as Dictionary<string, object>;
            if (d == null) return keys;
            keys.AddRange(d.Keys);
            keys.Sort((a, b) => J.Num(a, 0).CompareTo(J.Num(b, 0)));
            return keys;
        }

        void DrawReach(Graphics g, RectangleF r)
        {
            Card(g, r, "How often the champion reaches each tile");
            var keys = ReachKeys();
            float y = r.Y + S(46);
            if (keys.Count == 0)
            {
                T(g, "Shows up once there is a champion.", fSmall, Pal.Muted, r.X + S(16), y);
                return;
            }
            foreach (string k in keys)
            {
                double frac = J.Num(J.Get(status, "champion", "eval", "reach", k));
                double tile = J.Num(k, 0);
                bool big = tile >= 2048;
                var bs = M(g, k, fBadge);
                var badge = new RectangleF(r.X + S(16), y, S(46), S(20));
                Round(g, big ? Pal.Accent : Pal.Paper3, badge, S(3));
                T(g, k, fBadge, big ? Pal.AccentInk : Pal.Ink2, badge.X + (badge.Width - bs.Width) / 2f, badge.Y + (badge.Height - bs.Height) / 2f);
                string pct = F.Pct(frac);
                float pw = M(g, "100%", fSmall).Width;
                float bx = badge.Right + S(12), bw = r.Right - S(16) - pw - S(12) - bx;
                Bar(g, bx, y + S(8), bw, S(5), frac, big ? Pal.Accent : Pal.Mid);
                TR(g, pct, fSmall, Pal.Ink, r.Right - S(16), y + (S(20) - H(g, fSmall)) / 2f);
                y += S(26);
            }
        }

        void DrawBudget(Graphics g, RectangleF r)
        {
            Card(g, r, "Today’s Cloudflare budget");
            double fraction = J.Num(J.Get(status, "budget", "fraction"), 0.8);
            string[,] rows = {
                { "Durable Object requests", "doRequests" },
                { "Rows written", "rowsWritten" },
                { "Rows read", "rowsRead" },
                { "Compute, GB-seconds", "gbSeconds" },
            };
            float y = r.Y + S(44);
            float x0 = r.X + S(16), w = r.Width - S(32);
            for (int i = 0; i < rows.GetLength(0); i++)
            {
                string key = rows[i, 1];
                double used = J.Num(J.Get(status, "budget", "used", key));
                double cap = J.Num(J.Get(status, "budget", "caps", key));
                double allowance = cap / fraction;
                T(g, rows[i, 0], fSmall, Pal.Ink2, x0, y);
                string amt = (used < 100 && used % 1 != 0 ? used.ToString("0.0", CultureInfo.InvariantCulture) : F.N(used)) + " of " + F.N(allowance);
                TR(g, amt, fSmall, Pal.Muted, x0 + w, y);
                float by = y + H(g, fSmall) + S(5);
                double frac = used / allowance;
                Bar(g, x0, by, w, S(5), frac, used >= cap ? Pal.Error : Pal.Accent);
                float tx = x0 + (float)(fraction * w);
                Fill(g, Pal.Ink2, new RectangleF(tx, by - S(3), Math.Max(1f, (float)Math.Floor(s)), S(11)));
                y = by + S(18);
            }
            double left = (NextMidnightUtc() - DateTime.UtcNow).TotalMilliseconds;
            float fy = y + S(2);
            T(g, "Training stops for the day at the " + F.Pct(fraction) + " mark.", fSmall, Pal.Muted, x0, fy);
            T(g, "Resets at 00:00 UTC (" + F.Clock(NextMidnightUtc()) + " here), in " + F.Dur(left) + ".", fSmall, Pal.Muted, x0, fy + H(g, fSmall) + S(3));
        }

        void DrawRecent(Graphics g, RectangleF r)
        {
            Card(g, r, "Latest training games");
            recentHit = RectangleF.Empty;
            recentCount = 0;
            object[] rec = J.Arr(J.Get(status, "run", "recent"));

            var area = new RectangleF(r.X + S(16), r.Y + S(44), r.Width - S(32), r.Height - S(44) - S(32));
            int n = rec.Length;
            if (n == 0)
            {
                T(g, "Games show up here as this generation plays them.", fSmall, Pal.Muted, area.X, area.Y + S(10));
                return;
            }
            double max = 1;
            for (int i = 0; i < n; i++) max = Math.Max(max, J.Num(J.Arr(rec[i]).Length > 0 ? J.Arr(rec[i])[0] : null, 0));
            float slot = area.Width / Math.Max(24, n);
            float bw = Math.Max(S(3), slot * 0.62f);
            recentHit = new RectangleF(area.X, r.Y + S(36), slot * n, r.Bottom - r.Y - S(36));
            recentSlot = slot;
            recentCount = n;
            int hi = -1;
            if (recentHit.Contains(mouse)) hi = Math.Min(n - 1, (int)((mouse.X - area.X) / slot));

            for (int i = 0; i < n; i++)
            {
                object[] game = J.Arr(rec[i]);
                double score = game.Length > 0 ? J.Num(game[0], 0) : 0;
                int tile = game.Length > 1 ? (int)J.Num(game[1], 0) : 0;
                float h = Math.Max(S(2), (float)(score / max) * area.Height);
                float x = area.X + i * slot + (slot - bw) / 2;
                Color c = tile >= 12 ? Pal.Accent : tile == 11 ? Pal.AccentDim : Pal.Lo;
                if (hi >= 0 && i != hi) c = Color.FromArgb(150, c);
                Fill(g, c, new RectangleF(x, area.Bottom - h, bw, h));
                TC(g, F.Tile(tile), fTiny, i == hi ? Pal.Ink : Pal.Muted, x + bw / 2, area.Bottom + S(7));
            }

            string right;
            if (hi >= 0)
            {
                object[] game = J.Arr(rec[hi]);
                int tile = game.Length > 1 ? (int)J.Num(game[1], 0) : 0;
                right = F.N(game.Length > 0 ? J.Num(game[0], 0) : double.NaN) + " points, biggest tile " + (tile > 0 ? (1 << tile).ToString(CultureInfo.InvariantCulture) : "–");
            }
            else
            {
                double avg = J.Num(J.Get(status, "run", "train", "avg"));
                double best = J.Num(J.Get(status, "run", "train", "best"));
                right = "This generation so far: average " + F.N(avg) + ", best " + F.N(best);
            }
            TR(g, right, fSmall, hi >= 0 ? Pal.Ink : Pal.Muted, r.Right - S(16), r.Y + S(14));
        }

        void DrawEvents(Graphics g, RectangleF r)
        {
            Card(g, r, "Trainer log");
            object[] ev = J.Arr(J.Get(status, "events"));
            float y = r.Y + S(42), lh = H(g, fSmall) + S(7);
            float tw = M(g, "12:00 PM", fSmall).Width + S(14);
            for (int i = ev.Length - 1; i >= 0 && y + lh <= r.Bottom - S(8); i--)
            {
                double t = J.Num(J.Get(ev[i], "t"));
                string msg = J.Str(J.Get(ev[i], "msg"));
                if (!double.IsNaN(t)) T(g, F.Clock(F.FromMs(t)), fSmall, Pal.Muted, r.X + S(16), y);
                bool champ = msg.Contains("new champion");
                TE(g, msg, fSmall, champ ? Pal.Accent : Pal.Ink2, new RectangleF(r.X + S(16) + tw, y, r.Width - S(32) - tw, lh));
                y += lh;
            }
        }
    }
}
