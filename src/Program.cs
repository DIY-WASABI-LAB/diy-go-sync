using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace DiyGoSync
{
    internal static class AppLog
    {
        private static readonly string[] Dirs = new string[]
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DiyGoSync"),
            Path.GetDirectoryName(Application.ExecutablePath),
            Path.Combine(Path.GetTempPath(), "DiyGoSync")
        };

        public static void Write(string message)
        {
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + message + Environment.NewLine;
            foreach (string dir in Dirs)
            {
                try
                {
                    Directory.CreateDirectory(dir);
                    File.AppendAllText(Path.Combine(dir, "sync.log"), line, new UTF8Encoding(false));
                    return;
                }
                catch { }
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            AppLog.Write("Main start");
            try
            {
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += delegate(object sender, System.Threading.ThreadExceptionEventArgs e)
                {
                    AppLog.Write("ThreadException: " + e.Exception);
                };
                AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs e)
                {
                    AppLog.Write("UnhandledException: " + (e.ExceptionObject == null ? "(null)" : e.ExceptionObject.ToString()));
                };
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                string userData = null;
                if (args != null && args.Length >= 2 && string.Equals(args[0], "--user-data", StringComparison.OrdinalIgnoreCase))
                {
                    userData = args[1];
                }
                Application.Run(new MainForm(userData));
                AppLog.Write("Main exit");
            }
            catch (Exception ex)
            {
                AppLog.Write("Main failure: " + ex);
                MessageBox.Show("DIY-GO-同步端启动失败：\n\n" + ex.Message, "DIY-GO-同步端", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }

    internal sealed class MainForm : Form
    {
        private const string AppOrigin = "https://jiemoai.work";
        private const string AppPrefix = "/diygo-sync/";
        private const string HarnessPrefix = "/harness/";
        private const string StartUrl = AppOrigin + AppPrefix + "index.html";
        private const int LocalHubPort = 1237;
        private const int LocalPluginPort = 18780;
        private const int LocalTimeoutMs = 65000;
        private const int LocalMaxResponseBytes = 32 * 1024 * 1024;

        private readonly string userDataFolder;
        private readonly string webRoot;
        private WebView2 webView;
        private bool fullscreen;
        private FormBorderStyle previousBorder;
        private FormWindowState previousState;
        private Rectangle previousBounds;
        private int dshAuthReloads;
        private bool customMaximized;
        private Rectangle customRestoreBounds;
        private const long MaxDownloadBytes = 256L * 1024 * 1024;
        private readonly Dictionary<string, DownloadWriter> downloads =
            new Dictionary<string, DownloadWriter>(StringComparer.Ordinal);

        private sealed class DownloadWriter
        {
            public string Name;
            public string Path;
            public FileStream Stream;
            public long Total;
        }

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        private const int WM_NCCALCSIZE = 0x0083;
        private const int WM_NCLBUTTONDOWN = 0x00A1;
        private const int HTCAPTION = 0x0002;

        public MainForm(string userData)
        {
            AppLog.Write("MainForm ctor");
            userDataFolder = userData;
            webRoot = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(Application.ExecutablePath), "web"));
            Text = "DeepSeek Harness";
            FormBorderStyle = FormBorderStyle.None;
            ClientSize = new Size(1280, 800);
            MinimumSize = new Size(920, 620);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            try
            {
                Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                // The embedded application icon is best-effort; the window can still start.
            }
            Load += OnLoad;
            KeyPreview = true;
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                // Borderless but resizable: JS edge handles send WM_NCLBUTTONDOWN.
                cp.Style |= 0x00040000; // WS_THICKFRAME
                return cp;
            }
        }

        protected override void WndProc(ref Message m)
        {
            // Keep the whole client area under the custom DSH-style titlebar.
            if (m.Msg == WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
            {
                m.Result = IntPtr.Zero;
                return;
            }
            base.WndProc(ref m);
        }

        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            if (keyData == Keys.F11)
            {
                ToggleFullscreen();
                return true;
            }
            return base.ProcessCmdKey(ref msg, keyData);
        }

        private static string TryPrepareProfileFolder(string candidate)
        {
            if (string.IsNullOrEmpty(candidate)) return null;
            try
            {
                Directory.CreateDirectory(candidate);
                string probe = Path.Combine(candidate, ".diygo-write-test");
                File.WriteAllText(probe, "ok");
                File.Delete(probe);
                return candidate;
            }
            catch (Exception ex)
            {
                AppLog.Write("Profile folder unavailable: " + candidate + " | " + ex.Message);
                return null;
            }
        }

        private string SelectProfileFolder()
        {
            string exeDir = Path.GetDirectoryName(Application.ExecutablePath);
            string[] candidates = new string[]
            {
                userDataFolder,
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DiyGoSync", "WebView2"),
                Path.Combine(exeDir, "userdata", "WebView2"),
                Path.Combine(Path.GetTempPath(), "DiyGoSync", "WebView2")
            };
            foreach (string candidate in candidates)
            {
                string ready = TryPrepareProfileFolder(candidate);
                if (ready != null) return ready;
            }
            throw new InvalidOperationException("找不到可写的 WebView2 用户数据目录");
        }

        private async void OnLoad(object sender, EventArgs e)
        {
            try
            {
                AppLog.Write("OnLoad start");
                try
                {
                    int corner = 2; // DWMWCP_ROUND
                    DwmSetWindowAttribute(Handle, 33, ref corner, sizeof(int));
                }
                catch (Exception ex) { AppLog.Write("DWM chrome setup skipped: " + ex.Message); }
                string folder = SelectProfileFolder();
                AppLog.Write("WebView2 profile: " + folder);
                ServicePointManager.Expect100Continue = false;

                webView = new WebView2();
                webView.Dock = DockStyle.Fill;
                webView.CreationProperties = new CoreWebView2CreationProperties
                {
                    UserDataFolder = folder
                };
                Controls.Add(webView);
                AppLog.Write("Ensuring CoreWebView2");
                await webView.EnsureCoreWebView2Async();
                AppLog.Write("CoreWebView2 ready");

                CoreWebView2 core = webView.CoreWebView2;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.AreBrowserAcceleratorKeysEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = true;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.IsZoomControlEnabled = false;
                core.AddWebResourceRequestedFilter(AppOrigin + AppPrefix + "*", CoreWebView2WebResourceContext.All);
                core.AddWebResourceRequestedFilter(AppOrigin + HarnessPrefix + "*", CoreWebView2WebResourceContext.All);
                core.WebResourceRequested += OnWebResourceRequested;
                core.WebMessageReceived += OnWebMessageReceived;
                core.NavigationCompleted += OnNavigationCompleted;
                core.NewWindowRequested += OnNewWindowRequested;
                string backScript = @"(function(){
                  if (window.__diygoBackInstalled) return;
                  if (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') return;
                  window.__diygoBackInstalled = true;
                  function addBackButton(){
                    if (!document.body || document.getElementById('diygo-back-to-sync')) return;
                    var b = document.createElement('button');
                    b.id = 'diygo-back-to-sync';
                    b.textContent = 'DIY-GO · 返回同步端';
                    b.style.cssText = 'position:fixed;right:14px;top:46px;z-index:2147483647;height:30px;padding:0 11px;border:1px solid #dce2ec;border-radius:9px;background:rgba(255,255,255,.94);color:#43506a;font:12px/1.2 Segoe UI,Microsoft YaHei,sans-serif;box-shadow:0 5px 18px rgba(30,42,70,.13);cursor:pointer';
                    b.onclick = function(){ try { window.chrome.webview.postMessage('diygo-back'); } catch(e){} };
                    document.body.appendChild(b);
                  }
                  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addBackButton);
                  else addBackButton();
                  setInterval(addBackButton, 2000);
                })();";
                await core.AddScriptToExecuteOnDocumentCreatedAsync(backScript);
                AppLog.Write("Navigating " + StartUrl);
                core.Navigate(StartUrl);
            }
            catch (Exception ex)
            {
                AppLog.Write("OnLoad failure: " + ex);
                MessageBox.Show(
                    "DIY-GO-同步端启动失败。\n\n" + ex.Message +
                    "\n\n请确认已安装 Microsoft Edge WebView2 Runtime（Windows 11 通常自带；Windows 10 可从微软官网安装）。",
                    "DIY-GO-同步端",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                Close();
            }
        }

        private void OnWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            Uri uri;
            if (!Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out uri)) return;
            if (!string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase)) return;
            if (!string.Equals(uri.Host, "jiemoai.work", StringComparison.OrdinalIgnoreCase)) return;
            bool isHarness = uri.AbsolutePath.StartsWith(HarnessPrefix, StringComparison.Ordinal);
            if (!uri.AbsolutePath.StartsWith(AppPrefix, StringComparison.Ordinal) && !isHarness) return;

            string relative;
            string assetRoot;
            if (isHarness)
            {
                relative = Uri.UnescapeDataString(uri.AbsolutePath.Substring(HarnessPrefix.Length));
                assetRoot = Path.Combine(webRoot, "harness");
            }
            else
            {
                relative = Uri.UnescapeDataString(uri.AbsolutePath.Substring(AppPrefix.Length));
                assetRoot = webRoot;
            }
            if (string.IsNullOrEmpty(relative)) relative = "index.html";
            relative = relative.Replace('/', Path.DirectorySeparatorChar);
            string full = Path.GetFullPath(Path.Combine(assetRoot, relative));
            string rootWithSep = Path.GetFullPath(assetRoot).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            if (!full.StartsWith(rootWithSep, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
            {
                e.Response = webView.CoreWebView2.Environment.CreateWebResourceResponse(
                    new MemoryStream(),
                    404,
                    "Not Found",
                    "Content-Type: text/plain; charset=utf-8\r\nCache-Control: no-store");
                return;
            }

            e.Response = webView.CoreWebView2.Environment.CreateWebResourceResponse(
                File.OpenRead(full),
                200,
                "OK",
                "Content-Type: " + MimeFor(full) + "\r\nCache-Control: no-store");
        }

        private async void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            try
            {
                CoreWebView2 core = webView == null ? null : webView.CoreWebView2;
                if (core == null || !core.Source.StartsWith("http://127.0.0.1:", StringComparison.OrdinalIgnoreCase)) return;
                if (e.HttpStatusCode != 401) return;
                await Task.Delay(1000);
                if (webView == null || webView.CoreWebView2 == null || dshAuthReloads >= 1) return;
                string result = await core.ExecuteScriptAsync(
                    "document.body && document.body.innerText.indexOf('dsh web authentication required') >= 0 ? 'yes' : 'no'");
                if (result == "\"yes\"")
                {
                    dshAuthReloads++;
                    AppLog.Write("DSH SameSite cookie needs one same-origin reload; reloading " + dshAuthReloads);
                    core.Reload();
                }
            }
            catch (Exception ex) { AppLog.Write("DSH auth reload check failed: " + ex.Message); }
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string message = null;
            try { message = e.TryGetWebMessageAsString(); }
            catch { message = null; }
            if (string.IsNullOrEmpty(message)) message = e.WebMessageAsJson;
            if (string.IsNullOrEmpty(message)) return;
            if (message == "\"toggle-fullscreen\"" || message == "toggle-fullscreen")
            {
                ToggleFullscreen();
                return;
            }
            if (message == "titlebar-drag")
            {
                try
                {
                    if (customMaximized) ToggleMaximized(false);
                    ReleaseCapture();
                    SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
                }
                catch (Exception ex) { AppLog.Write("titlebar drag failed: " + ex.Message); }
                return;
            }
            if (message == "window-minimize")
            {
                BeginInvoke((Action)delegate { WindowState = FormWindowState.Minimized; });
                return;
            }
            if (message == "window-maximize-toggle")
            {
                BeginInvoke((Action)delegate { ToggleMaximized(!customMaximized); });
                return;
            }
            if (message == "window-close")
            {
                BeginInvoke((Action)delegate { Close(); });
                return;
            }
            if (message.StartsWith("window-resize|", StringComparison.Ordinal))
            {
                string direction = message.Substring("window-resize|".Length);
                int hit;
                switch (direction)
                {
                    case "top": hit = 12; break;
                    case "bottom": hit = 15; break;
                    case "left": hit = 10; break;
                    case "right": hit = 11; break;
                    case "top-left": hit = 13; break;
                    case "top-right": hit = 14; break;
                    case "bottom-left": hit = 16; break;
                    case "bottom-right": hit = 17; break;
                    default: hit = 0; break;
                }
                if (hit != 0 && !customMaximized)
                {
                    try
                    {
                        ReleaseCapture();
                        SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)hit, IntPtr.Zero);
                    }
                    catch (Exception ex) { AppLog.Write("window resize failed: " + ex.Message); }
                }
                return;
            }
            if (message.Length > 0 && message[0] == '"')
            {
                message = message.Substring(1, message.Length - 2);
            }
            if (message.StartsWith("secret-", StringComparison.Ordinal))
            {
                HandleSecretMessage(message);
                return;
            }
            if (message.StartsWith("download-", StringComparison.Ordinal))
            {
                HandleDownloadMessage(message);
                return;
            }
            if (message.StartsWith("open-dsh|", StringComparison.Ordinal))
            {
                string[] parts = message.Split('|');
                if (parts.Length == 3)
                {
                    try
                    {
                        string baseUrl = Encoding.UTF8.GetString(Convert.FromBase64String(parts[1]));
                        string cookiePair = Encoding.UTF8.GetString(Convert.FromBase64String(parts[2]));
                        Uri uri = new Uri(baseUrl);
                        if (uri.Scheme != Uri.UriSchemeHttp || (uri.Host != "127.0.0.1" && uri.Host != "localhost"))
                            throw new InvalidOperationException("only loopback DSH URLs are allowed");
                        int eq = cookiePair.IndexOf('=');
                        if (eq <= 0) throw new InvalidOperationException("invalid DSH cookie");
                        string cookieName = cookiePair.Substring(0, eq);
                        string cookieValue = cookiePair.Substring(eq + 1);
                        BeginInvoke((Action)delegate
                        {
                            try
                            {
                                CoreWebView2 core = webView == null ? null : webView.CoreWebView2;
                                if (core == null) return;
                                CoreWebView2Cookie cookie = core.CookieManager.CreateCookie(cookieName, cookieValue, uri.Host, "/");
                                cookie.IsHttpOnly = true;
                                cookie.SameSite = CoreWebView2CookieSameSiteKind.Strict;
                                core.CookieManager.AddOrUpdateCookie(cookie);
                                dshAuthReloads = 0;
                                AppLog.Write("Opening DSH with native auth cookie");
                                core.Navigate(baseUrl);
                            }
                            catch (Exception ex) { AppLog.Write("open-dsh navigation failed: " + ex.Message); }
                        });
                        return;
                    }
                    catch (Exception ex) { AppLog.Write("open-dsh malformed message: " + ex.Message); }
                }
            }
            if (message == "diygo-back")
            {
                BeginInvoke((Action)delegate
                {
                    try
                    {
                        if (webView != null && webView.CoreWebView2 != null) webView.CoreWebView2.Navigate(StartUrl);
                    }
                    catch (Exception ex) { AppLog.Write("diygo-back failed: " + ex.Message); }
                });
                return;
            }
            if (message.StartsWith("local-http|", StringComparison.Ordinal))
            {
                HandleLocalHttp(message);
                return;
            }
            const string openPrefix = "open-external:";
            if (message.StartsWith(openPrefix, StringComparison.OrdinalIgnoreCase))
            {
                string url = message.Substring(openPrefix.Length);
                Uri target;
                if (Uri.TryCreate(url, UriKind.Absolute, out target) &&
                    string.Equals(target.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                    (string.Equals(target.Host, "jiemoai.work", StringComparison.OrdinalIgnoreCase) ||
                     string.Equals(target.Host, "www.jiemoai.work", StringComparison.OrdinalIgnoreCase)))
                {
                    try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(target.AbsoluteUri) { UseShellExecute = true }); }
                    catch { }
                }
            }
        }

        /*
         * Local-loader bridge.
         *
         * The page runs on the fake https://jiemoai.work origin, so it cannot
         * call http://127.0.0.1 directly because of mixed-content rules.
         * Keep all local DSH traffic here in the native host, restricted to the
         * dsh-phone-cast plugin (18780) and model-loader API hub (1237) loopback
         * ports and their small set of OpenAI-compatible endpoints. Both ports
         * allow multiple simultaneous clients; they are not exclusive.
         */
        private static bool IsAllowedLocalId(string id)
        {
            if (string.IsNullOrEmpty(id) || id.Length > 120) return false;
            for (int i = 0; i < id.Length; i++)
            {
                char c = id[i];
                bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                          (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.';
                if (!ok) return false;
            }
            return true;
        }

        private const string LocalAuthTokenFileName = "dsh-phone-cast.token";

        private static string ReadLocalPluginToken()
        {
            try
            {
                string path = Environment.GetEnvironmentVariable("DSH_PHONE_CAST_TOKEN_FILE");
                if (string.IsNullOrEmpty(path) || path.Trim().Length == 0)
                {
                    string dir = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DiyGoSync");
                    path = Path.Combine(dir, LocalAuthTokenFileName);
                }
                else
                {
                    path = path.Trim();
                }
                if (!File.Exists(path)) return "";
                string token = File.ReadAllText(path, new UTF8Encoding(false)).Trim();
                if (token.Length < 16 || token.Length > 256) return "";
                return token;
            }
            catch
            {
                return "";
            }
        }

        private static bool IsAllowedLocalUrl(Uri uri)
        {
            if (uri == null || !uri.IsAbsoluteUri) return false;
            if (!string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase)) return false;
            if (!uri.IsLoopback) return false;
            if (uri.Port != LocalHubPort && uri.Port != LocalPluginPort) return false;
            string path = uri.AbsolutePath;
            return string.Equals(path, "/health", StringComparison.Ordinal) ||
                   path.StartsWith("/v1/", StringComparison.Ordinal);
        }

        private void HandleLocalHttp(string message)
        {
            string[] parts = message.Split(new char[] { '|' }, 5);
            if (parts.Length != 5)
            {
                AppLog.Write("local-http malformed");
                return;
            }
            string id = parts[1];
            string method = (parts[2] ?? "").Trim().ToUpperInvariant();
            if (!IsAllowedLocalId(id) || (method != "GET" && method != "POST"))
            {
                PostLocalResult(id, 0, "本地请求格式不正确", new byte[0]);
                return;
            }
            string url;
            byte[] body = new byte[0];
            try
            {
                url = Encoding.UTF8.GetString(Convert.FromBase64String(parts[3] ?? ""));
                if (!string.IsNullOrEmpty(parts[4]))
                {
                    body = Convert.FromBase64String(parts[4]);
                }
            }
            catch
            {
                PostLocalResult(id, 0, "本地请求编码不正确", new byte[0]);
                return;
            }
            Uri uri;
            if (!Uri.TryCreate(url, UriKind.Absolute, out uri) || !IsAllowedLocalUrl(uri))
            {
                PostLocalResult(id, 0, "本地装载器地址不受支持", new byte[0]);
                return;
            }
            Task.Run(delegate
            {
                int status = 0;
                string error = "";
                byte[] responseBody = new byte[0];
                try
                {
                    status = LocalFetch(uri, method, body, out error, out responseBody);
                }
                catch (Exception ex)
                {
                    error = ex.GetType().Name + ": " + ex.Message;
                    status = 0;
                    responseBody = new byte[0];
                }
                PostLocalResult(id, status, error, responseBody);
            });
        }

        private static int LocalFetch(Uri uri, string method, byte[] body, out string error, out byte[] responseBody)
        {
            error = "";
            responseBody = new byte[0];
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(uri);
            req.Method = method;
            req.Proxy = null;
            req.Timeout = LocalTimeoutMs;
            req.ReadWriteTimeout = LocalTimeoutMs;
            req.AllowAutoRedirect = false;
            req.KeepAlive = false;
            req.AutomaticDecompression = DecompressionMethods.None;
            req.Accept = "application/json";
            req.UserAgent = "DIY-GO-Sync";
            if (uri.Port == LocalPluginPort)
            {
                string pluginToken = ReadLocalPluginToken();
                if (!string.IsNullOrEmpty(pluginToken))
                {
                    req.Headers[HttpRequestHeader.Authorization] = "Bearer " + pluginToken;
                }
            }
            if (method == "POST")
            {
                req.ContentType = "application/json; charset=utf-8";
                req.ContentLength = body.Length;
                if (body.Length > 0)
                {
                    using (Stream requestStream = req.GetRequestStream())
                    {
                        requestStream.Write(body, 0, body.Length);
                    }
                }
            }
            HttpWebResponse resp = null;
            try
            {
                resp = (HttpWebResponse)req.GetResponse();
            }
            catch (WebException wex)
            {
                resp = wex.Response as HttpWebResponse;
                if (resp == null)
                {
                    error = wex.Message;
                    return 0;
                }
            }
            try
            {
                int status = (int)resp.StatusCode;
                using (Stream responseStream = resp.GetResponseStream())
                {
                    if (responseStream != null)
                    {
                        using (MemoryStream ms = new MemoryStream())
                        {
                            byte[] buffer = new byte[65536];
                            int n;
                            while ((n = responseStream.Read(buffer, 0, buffer.Length)) > 0)
                            {
                                ms.Write(buffer, 0, n);
                                if (ms.Length > LocalMaxResponseBytes)
                                {
                                    error = "本地装载器响应过大";
                                    return 0;
                                }
                            }
                            responseBody = ms.ToArray();
                        }
                    }
                }
                if (status >= 400) error = "HTTP " + status;
                return status;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return 0;
            }
            finally
            {
                try { resp.Close(); } catch { }
            }
        }

        private void PostLocalResult(string id, int status, string error, byte[] body)
        {
            if (string.IsNullOrEmpty(id)) return;
            string message = "local-http-result|" + id + "|" + status + "|" +
                Convert.ToBase64String(Encoding.UTF8.GetBytes(error ?? "")) + "|" +
                Convert.ToBase64String(body ?? new byte[0]);
            MethodInvoker send = delegate
            {
                try
                {
                    if (IsDisposed || webView == null || webView.CoreWebView2 == null) return;
                    webView.CoreWebView2.PostWebMessageAsString(message);
                }
                catch (Exception ex)
                {
                    AppLog.Write("local-http result failed: " + ex.Message);
                }
            };
            try
            {
                if (!IsHandleCreated) return;
                if (!InvokeRequired) send();
                else BeginInvoke(send);
            }
            catch (Exception ex)
            {
                AppLog.Write("local-http dispatch failed: " + ex.Message);
            }
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            Uri target;
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out target)) return;
            if (!string.Equals(target.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(target.Scheme, "http", StringComparison.OrdinalIgnoreCase)) return;
            try
            {
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(target.AbsoluteUri)
                {
                    UseShellExecute = true
                });
            }
            catch (Exception ex)
            {
                AppLog.Write("open external failed: " + ex.Message);
            }
        }

        private static bool IsInvalidFileNameChar(char c)
        {
            if (c < 32 || c == 127) return true;
            return "<>:\"/\\|?*".IndexOf(c) >= 0;
        }

        private static string SafeDownloadName(string value)
        {
            string name = value == null ? "" : value;
            int slash = name.LastIndexOfAny(new char[] { '\\', '/' });
            if (slash >= 0) name = name.Substring(slash + 1);
            StringBuilder builder = new StringBuilder(name.Length);
            foreach (char c in name) builder.Append(IsInvalidFileNameChar(c) ? '_' : c);
            name = builder.ToString().Trim();
            name = name.TrimEnd('.', ' ');
            if (name.Length == 0 || name == "." || name == "..") name = "download.bin";
            if (name.Length > 180) name = name.Substring(0, 180);
            return name;
        }

        private static string UniqueDownloadPath(string dir, string name)
        {
            string path = Path.Combine(dir, name);
            if (!File.Exists(path)) return path;
            string baseName = Path.GetFileNameWithoutExtension(name);
            string ext = Path.GetExtension(name);
            for (int i = 1; i < 10000; i++)
            {
                path = Path.Combine(dir, baseName + " (" + i + ")" + ext);
                if (!File.Exists(path)) return path;
            }
            return Path.Combine(dir, DateTime.Now.Ticks + "-" + name);
        }

        private void NotifyDownloadResult(bool ok, string text)
        {
            try
            {
                if (webView != null && webView.CoreWebView2 != null)
                {
                    string payload = "download-result|" + (ok ? "ok" : "error") + "|" +
                        Convert.ToBase64String(Encoding.UTF8.GetBytes(text ?? ""));
                    webView.CoreWebView2.PostWebMessageAsString(payload);
                }
            }
            catch (Exception ex) { AppLog.Write("download result notify failed: " + ex.Message); }
        }

        private void FailDownload(string id, DownloadWriter writer, string message)
        {
            if (id != null) downloads.Remove(id);
            if (writer != null)
            {
                try { writer.Stream.Close(); } catch { }
                try { File.Delete(writer.Path); } catch { }
            }
            NotifyDownloadResult(false, message == null || message.Length == 0 ? "写入失败" : message);
        }

        // DPAPI (CurrentUser) sealing for the room key persisted by the page.
        // Plaintext key never reaches disk/logs; only ciphertext is returned to localStorage.
        private void HandleSecretMessage(string message)
        {
            string[] parts = message.Split('|');
            if (parts.Length != 3) return;
            string op = parts[0];
            string id = parts[1];
            string data = parts[2];
            if (!IsAllowedLocalId(id) || data.Length > 65536) return;
            string status = "ok";
            string output = "";
            try
            {
                byte[] input = Convert.FromBase64String(data);
                byte[] result;
                if (op == "secret-seal" && input.Length <= 8192)
                {
                    result = ProtectedData.Protect(input, null, DataProtectionScope.CurrentUser);
                }
                else if (op == "secret-unseal")
                {
                    result = ProtectedData.Unprotect(input, null, DataProtectionScope.CurrentUser);
                }
                else
                {
                    return;
                }
                output = Convert.ToBase64String(result);
            }
            catch (Exception ex)
            {
                status = "err";
                output = "";
                AppLog.Write("secret " + op + " failed: " + ex.GetType().Name);
            }
            string reply = "secret-result|" + id + "|" + status + "|" + output;
            MethodInvoker send = delegate
            {
                try
                {
                    if (IsDisposed || webView == null || webView.CoreWebView2 == null) return;
                    webView.CoreWebView2.PostWebMessageAsString(reply);
                }
                catch (Exception ex) { AppLog.Write("secret result post failed: " + ex.GetType().Name); }
            };
            try
            {
                if (!IsHandleCreated) return;
                if (!InvokeRequired) send();
                else BeginInvoke(send);
            }
            catch (Exception ex) { AppLog.Write("secret result dispatch failed: " + ex.GetType().Name); }
        }

        private void HandleDownloadMessage(string message)
        {
            string[] parts = message.Split('|');
            if (parts.Length < 2) return;
            try
            {
                if (parts[0] == "download-begin" && parts.Length == 4)
                {
                    string id = parts[1];
                    if (id.Length == 0 || id.Length > 120 || !IsAllowedLocalId(id) || downloads.ContainsKey(id)) return;
                    string name;
                    try { name = SafeDownloadName(Encoding.UTF8.GetString(Convert.FromBase64String(parts[2]))); }
                    catch { return; }
                    List<string> dirs = new List<string>();
                    dirs.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads"));
                    dirs.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DiyGoSync", "Downloads"));
                    dirs.Add(Path.Combine(Path.GetDirectoryName(Application.ExecutablePath), "downloads"));
                    string lastError = "无法写入下载目录";
                    foreach (string dir in dirs)
                    {
                        try
                        {
                            if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                            string path = UniqueDownloadPath(dir, name);
                            FileStream stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read);
                            DownloadWriter writer = new DownloadWriter();
                            writer.Name = name;
                            writer.Path = path;
                            writer.Stream = stream;
                            downloads[id] = writer;
                            return;
                        }
                        catch (Exception ex)
                        {
                            lastError = ex.Message;
                            AppLog.Write("download directory failed (" + dir + "): " + lastError);
                        }
                    }
                    NotifyDownloadResult(false, lastError);
                    return;
                }
                if (parts[0] == "download-chunk" && parts.Length == 3)
                {
                    DownloadWriter writer;
                    if (!downloads.TryGetValue(parts[1], out writer)) return;
                    byte[] bytes = Convert.FromBase64String(parts[2]);
                    if (writer.Total + bytes.Length > MaxDownloadBytes)
                    {
                        FailDownload(parts[1], writer, "文件过大");
                        return;
                    }
                    writer.Stream.Write(bytes, 0, bytes.Length);
                    writer.Total += bytes.Length;
                    return;
                }
                if (parts[0] == "download-end" && parts.Length == 4)
                {
                    DownloadWriter writer;
                    if (!downloads.TryGetValue(parts[1], out writer)) return;
                    downloads.Remove(parts[1]);
                    try { writer.Stream.Close(); } catch { }
                    bool ok = parts[2] == "1";
                    if (!ok)
                    {
                        try { File.Delete(writer.Path); } catch { }
                        string reason = "写入失败";
                        try
                        {
                            string decoded = Encoding.UTF8.GetString(Convert.FromBase64String(parts[3]));
                            if (decoded.Length > 0) reason = decoded;
                        }
                        catch { }
                        NotifyDownloadResult(false, reason);
                        return;
                    }
                    NotifyDownloadResult(true, writer.Path);
                    return;
                }
            }
            catch (Exception ex)
            {
                AppLog.Write("download message failed: " + ex.Message);
                if (parts.Length >= 2)
                {
                    DownloadWriter writer;
                    if (downloads.TryGetValue(parts[1], out writer)) FailDownload(parts[1], writer, "无法写入系统下载目录");
                }
                NotifyDownloadResult(false, "无法写入系统下载目录");
            }
        }

        private void ToggleMaximized(bool maximize)
        {
            try
            {
                if (maximize == customMaximized) return;
                if (maximize)
                {
                    customRestoreBounds = Bounds;
                    customMaximized = true;
                    Bounds = Screen.FromControl(this).WorkingArea;
                }
                else
                {
                    customMaximized = false;
                    Bounds = customRestoreBounds;
                }
                NotifyMaximized();
            }
            catch (Exception ex) { AppLog.Write("toggle maximized failed: " + ex.Message); }
        }

        private void NotifyMaximized()
        {
            try
            {
                if (webView != null && webView.CoreWebView2 != null)
                {
                    webView.CoreWebView2.PostWebMessageAsString("window-maximized|" + (customMaximized ? "1" : "0"));
                }
            }
            catch (Exception ex) { AppLog.Write("notify maximized failed: " + ex.Message); }
        }

        private void ToggleFullscreen()
        {
            if (!fullscreen)
            {
                previousBorder = FormBorderStyle;
                previousState = WindowState;
                previousBounds = Bounds;
                if (customMaximized) customMaximized = false;
                FormBorderStyle = FormBorderStyle.None;
                WindowState = FormWindowState.Normal;
                Bounds = Screen.FromControl(this).Bounds;
                fullscreen = true;
            }
            else
            {
                FormBorderStyle = previousBorder;
                Bounds = previousBounds;
                WindowState = previousState;
                fullscreen = false;
            }
        }

        private static string MimeFor(string path)
        {
            switch (Path.GetExtension(path).ToLowerInvariant())
            {
                case ".html": return "text/html; charset=utf-8";
                case ".js": return "application/javascript; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".json": return "application/json; charset=utf-8";
                case ".png": return "image/png";
                case ".jpg":
                case ".jpeg": return "image/jpeg";
                case ".svg": return "image/svg+xml";
                case ".ico": return "image/x-icon";
                case ".woff": return "font/woff";
                case ".woff2": return "font/woff2";
                default: return "application/octet-stream";
            }
        }
    }
}
