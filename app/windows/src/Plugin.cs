using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Windows.Threading;
using Forms = System.Windows.Forms;

namespace CrossPet.Plugins
{
    /// <summary>Declares optional host behaviors a plugin wants to disable or extend.</summary>
    public sealed class PluginCapabilities
    {
        public bool DisableLocalPolling { get; set; }
        public bool DisableLocalQuota { get; set; }
        public bool DisableForegroundSwitch { get; set; }
        public bool DisableNativeIntegrations { get; set; }
        public bool DisableUpstreamUpdate { get; set; }
        public bool DisableNotebookBackfill { get; set; }
        public bool HasSettingsTab { get; set; }
        public string SettingsTabTitle { get; set; }
    }

    /// <summary>Plugin-managed companion pet bound to a remote or logical origin.</summary>
    public sealed class OriginCompanionSpec
    {
        public string OriginId { get; set; }
        public string DisplayName { get; set; }
        public string AccentColor { get; set; }
        public string CharacterId { get; set; }
        public bool Quota { get; set; }
    }

    /// <summary>External plugin contract loaded from &lt;InstallDir&gt;/plugins/*/*.dll.</summary>
    public interface ICrossPetPlugin : IDisposable
    {
        string Id { get; }
        string DisplayName { get; }
        PluginCapabilities Capabilities { get; }
        void Initialize(ICrossPetHost host);
        void OnWebReady(string windowId);
        bool OnWebMessage(string windowId, IDictionary<string, object> message);
        void OnBuildMenu(Forms.ContextMenuStrip menu, bool isTray, string windowId);
    }

    /// <summary>Host services exposed by CrossPet Windows shell to loaded plugins.</summary>
    public interface ICrossPetHost
    {
        string InstallDir { get; }
        string DataDir { get; }
        string CurrentDisplayMode { get; }
        void SetDisplayMode(string mode);
        void SwitchCharacter(string characterId, string why, string via = "plugin");
        void SetMainOriginBadge(string originId, string originName, string originColor);
        void PushCharState(string characterId, string stateJson, string originId = null, string originName = null, string originColor = null);
        void PushSessions(string characterId, string sessionsJson, string originId = null);
        void PushQuota(string characterId, string quotaJson, string originId = null);
        void PushWebEvent(string windowId, string eventName, string payloadJson);
        void SyncOriginCompanions(IList<OriginCompanionSpec> companions);
        bool RegisterHotKey(int id, uint modifiers, uint vk, Action callback);
        void UnregisterHotKey(int id);
        void EvalJs(string windowId, string js);
        void SetDockHold(string windowId, bool hold);
        bool TryGetWindowBounds(string windowId, out Rectangle bounds, out double dpiScale);
        void Log(string message);
    }

    internal sealed class PluginWebPageAssets
    {
        public List<string> Css { get; } = new List<string>();
        public List<string> Js { get; } = new List<string>();
    }

    internal sealed class PluginEntry
    {
        public ICrossPetPlugin Plugin { get; set; }
        public string DirectoryName { get; set; }
        public string DirectoryPath { get; set; }
        public PluginWebPageAssets IndexAssets { get; } = new PluginWebPageAssets();
        public PluginWebPageAssets SettingsAssets { get; } = new PluginWebPageAssets();
    }

    internal static class PluginManager
    {
        public const string PluginHost = "crosspet.plugin";

        static readonly List<PluginEntry> entries = new List<PluginEntry>();
        static readonly List<string> searchDirs = new List<string>();
        static bool loaded, initialized, resolverAttached;
        static PluginCapabilities aggregated = new PluginCapabilities();

        public static IReadOnlyList<PluginEntry> Entries => entries;
        public static PluginCapabilities Capabilities => aggregated;

        public static void LoadFrom(string installDir)
        {
            if (loaded) return;
            loaded = true;
            var pluginsRoot = Path.Combine(installDir ?? "", "plugins");
            if (!Directory.Exists(pluginsRoot)) return;

            AttachAssemblyResolver();
            var seenIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var dir in Directory.GetDirectories(pluginsRoot).OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
            {
                var dirName = Path.GetFileName(dir);
                if (string.IsNullOrEmpty(dirName) || dirName.StartsWith(".")) continue;
                searchDirs.Add(dir);

                var dlls = Directory.GetFiles(dir, "*.dll").OrderBy(f => f, StringComparer.OrdinalIgnoreCase).ToList();
                foreach (var dll in dlls)
                {
                    var fileName = Path.GetFileName(dll);
                    if (string.Equals(fileName, "CrossPet.dll", StringComparison.OrdinalIgnoreCase)
                        || fileName.StartsWith("Microsoft.Web.WebView2.", StringComparison.OrdinalIgnoreCase))
                        continue;

                    Assembly asm;
                    try { asm = Assembly.LoadFrom(dll); }
                    catch (Exception e) { Store.Log($"插件程序集跳过 {fileName}: {e.Message}"); continue; }

                    Type[] types;
                    try { types = asm.GetTypes(); }
                    catch (ReflectionTypeLoadException rtle) { types = rtle.Types.Where(t => t != null).ToArray(); }
                    catch (Exception e) { Store.Log($"插件类型扫描失败 {fileName}: {e.Message}"); continue; }

                    foreach (var t in types)
                    {
                        if (t == null || t.IsAbstract || t.IsInterface || !typeof(ICrossPetPlugin).IsAssignableFrom(t)) continue;
                        if (t.GetConstructor(Type.EmptyTypes) == null) continue;
                        try
                        {
                            var plugin = (ICrossPetPlugin)Activator.CreateInstance(t);
                            var id = plugin?.Id;
                            if (string.IsNullOrWhiteSpace(id) || !seenIds.Add(id))
                            {
                                try { plugin?.Dispose(); } catch { }
                                continue;
                            }
                            var entry = new PluginEntry
                            {
                                Plugin = plugin,
                                DirectoryName = dirName,
                                DirectoryPath = dir,
                            };
                            DiscoverWebAssets(entry);
                            entries.Add(entry);
                            Store.Log($"已加载插件: {plugin.Id} ({plugin.DisplayName ?? plugin.Id})");
                        }
                        catch (Exception e)
                        {
                            Store.Log($"实例化插件失败 {t.FullName}: {e}");
                        }
                    }
                }
            }

            RebuildCapabilities();
        }

        static void AttachAssemblyResolver()
        {
            if (resolverAttached) return;
            resolverAttached = true;
            AppDomain.CurrentDomain.AssemblyResolve += (_, args) =>
            {
                try
                {
                    var simpleName = new AssemblyName(args.Name).Name;
                    if (string.Equals(simpleName, typeof(ICrossPetPlugin).Assembly.GetName().Name, StringComparison.OrdinalIgnoreCase))
                        return typeof(ICrossPetPlugin).Assembly;
                    foreach (var dir in searchDirs)
                    {
                        var candidate = Path.Combine(dir, simpleName + ".dll");
                        if (File.Exists(candidate)) return Assembly.LoadFrom(candidate);
                    }
                }
                catch { }
                return null;
            };
        }

        static void DiscoverWebAssets(PluginEntry entry)
        {
            var webDir = Path.Combine(entry.DirectoryPath, "web");
            if (!Directory.Exists(webDir)) return;

            var manifestFile = Path.Combine(entry.DirectoryPath, "plugin.json");
            var manifest = File.Exists(manifestFile) ? Store.ReadJson(manifestFile) : null;
            if (manifest != null && manifest.TryGetValue("web", out var webObj) && webObj is Dictionary<string, object> webDict)
            {
                LoadManifestPage(entry, webDir, webDict, "index", entry.IndexAssets);
                LoadManifestPage(entry, webDir, webDict, "settings", entry.SettingsAssets);
                return;
            }

            foreach (var file in Directory.GetFiles(webDir).OrderBy(f => Path.GetFileName(f), StringComparer.OrdinalIgnoreCase))
            {
                var name = Path.GetFileName(file);
                if (name.EndsWith(".css", StringComparison.OrdinalIgnoreCase))
                {
                    var url = PluginAssetUrl(entry.DirectoryName, name);
                    if (name.EndsWith("settings.css", StringComparison.OrdinalIgnoreCase)) entry.SettingsAssets.Css.Add(url);
                    else entry.IndexAssets.Css.Add(url);
                }
                else if (name.EndsWith(".js", StringComparison.OrdinalIgnoreCase))
                {
                    var url = PluginAssetUrl(entry.DirectoryName, name);
                    if (name.EndsWith("settings.js", StringComparison.OrdinalIgnoreCase)) entry.SettingsAssets.Js.Add(url);
                    else entry.IndexAssets.Js.Add(url);
                }
            }
        }

        static void LoadManifestPage(PluginEntry entry, string webDir, Dictionary<string, object> webDict, string key, PluginWebPageAssets target)
        {
            if (!webDict.TryGetValue(key, out var pageObj)) return;
            var fullWeb = Path.GetFullPath(webDir).TrimEnd('\\', '/') + Path.DirectorySeparatorChar;
            void AddPath(string rel)
            {
                if (string.IsNullOrWhiteSpace(rel)) return;
                var clean = rel.Replace('\\', '/').TrimStart('/');
                if (clean.Contains("..")) return;
                var full = Path.GetFullPath(Path.Combine(webDir, clean.Replace('/', Path.DirectorySeparatorChar)));
                if (!full.StartsWith(fullWeb, StringComparison.OrdinalIgnoreCase) || !File.Exists(full)) return;
                var url = PluginAssetUrl(entry.DirectoryName, clean);
                if (clean.EndsWith(".css", StringComparison.OrdinalIgnoreCase)) target.Css.Add(url);
                else if (clean.EndsWith(".js", StringComparison.OrdinalIgnoreCase)) target.Js.Add(url);
            }

            if (pageObj is object[] arr)
            {
                foreach (var item in arr.OfType<string>()) AddPath(item);
            }
            else if (pageObj is Dictionary<string, object> d)
            {
                if (d.TryGetValue("css", out var cssObj) && cssObj is object[] cssArr)
                    foreach (var item in cssArr.OfType<string>()) AddPath(item);
                if (d.TryGetValue("js", out var jsObj) && jsObj is object[] jsArr)
                    foreach (var item in jsArr.OfType<string>()) AddPath(item);
            }
        }

        static string PluginAssetUrl(string dirName, string relPath)
        {
            var segs = relPath.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries).Select(Uri.EscapeDataString);
            return $"https://{PluginHost}/{Uri.EscapeDataString(dirName)}/web/{string.Join("/", segs)}";
        }

        static void RebuildCapabilities()
        {
            var caps = new PluginCapabilities();
            foreach (var e in entries)
            {
                var c = e.Plugin.Capabilities;
                if (c == null) continue;
                caps.DisableLocalPolling |= c.DisableLocalPolling;
                caps.DisableLocalQuota |= c.DisableLocalQuota;
                caps.DisableForegroundSwitch |= c.DisableForegroundSwitch;
                caps.DisableNativeIntegrations |= c.DisableNativeIntegrations;
                caps.DisableUpstreamUpdate |= c.DisableUpstreamUpdate;
                caps.DisableNotebookBackfill |= c.DisableNotebookBackfill;
                if (c.HasSettingsTab)
                {
                    caps.HasSettingsTab = true;
                    if (string.IsNullOrWhiteSpace(caps.SettingsTabTitle) && !string.IsNullOrWhiteSpace(c.SettingsTabTitle))
                        caps.SettingsTabTitle = c.SettingsTabTitle;
                }
            }
            if (caps.HasSettingsTab && string.IsNullOrWhiteSpace(caps.SettingsTabTitle))
                caps.SettingsTabTitle = "插件";
            aggregated = caps;
        }

        public static void InitializeAll(ICrossPetHost host)
        {
            if (initialized) return;
            initialized = true;
            foreach (var e in entries)
            {
                try { e.Plugin.Initialize(host); }
                catch (Exception ex) { Store.Log($"插件初始化失败 {e.Plugin.Id}: {ex}"); }
            }
            RebuildCapabilities();
        }

        public static void NotifyWebReady(string windowId)
        {
            foreach (var e in entries)
            {
                try { e.Plugin.OnWebReady(windowId); }
                catch (Exception ex) { Store.Log($"插件 OnWebReady 出错 {e.Plugin.Id} ({windowId}): {ex}"); }
            }
        }

        public static bool DispatchWebMessage(string windowId, IDictionary<string, object> message)
        {
            if (message == null || entries.Count == 0) return false;
            foreach (var e in entries)
            {
                try
                {
                    if (e.Plugin.OnWebMessage(windowId, message)) return true;
                }
                catch (Exception ex) { Store.Log($"插件 OnWebMessage 出错 {e.Plugin.Id} ({windowId}): {ex}"); }
            }
            return false;
        }

        public static void BuildMenu(Forms.ContextMenuStrip menu, bool isTray, string windowId)
        {
            if (menu == null || entries.Count == 0) return;
            foreach (var e in entries)
            {
                try { e.Plugin.OnBuildMenu(menu, isTray, windowId); }
                catch (Exception ex) { Store.Log($"插件 OnBuildMenu 出错 {e.Plugin.Id} ({windowId}): {ex}"); }
            }
        }

        public static void DisposeAll()
        {
            for (int i = entries.Count - 1; i >= 0; i--)
            {
                try { entries[i].Plugin.Dispose(); }
                catch (Exception ex) { Store.Log($"插件释放出错 {entries[i].Plugin.Id}: {ex}"); }
            }
        }

        public static Dictionary<string, object> CapabilitiesDictionary(PluginCapabilities caps = null)
        {
            var c = caps ?? aggregated;
            return new Dictionary<string, object>
            {
                ["disableLocalPolling"] = c.DisableLocalPolling,
                ["disableLocalQuota"] = c.DisableLocalQuota,
                ["disableForegroundSwitch"] = c.DisableForegroundSwitch,
                ["disableNativeIntegrations"] = c.DisableNativeIntegrations,
                ["disableUpstreamUpdate"] = c.DisableUpstreamUpdate,
                ["disableNotebookBackfill"] = c.DisableNotebookBackfill,
                ["hasSettingsTab"] = c.HasSettingsTab,
                ["settingsTabTitle"] = c.SettingsTabTitle ?? "插件",
            };
        }

        public static Dictionary<string, object> BootstrapPayload(string windowId, string page)
        {
            var plugins = entries.Select(e =>
            {
                var caps = e.Plugin.Capabilities ?? new PluginCapabilities();
                return (object)new Dictionary<string, object>
                {
                    ["id"] = e.Plugin.Id,
                    ["dir"] = e.DirectoryName,
                    ["displayName"] = e.Plugin.DisplayName ?? e.Plugin.Id,
                    ["capabilities"] = CapabilitiesDictionary(caps),
                    ["web"] = new Dictionary<string, object>
                    {
                        ["index"] = new Dictionary<string, object>
                        {
                            ["css"] = e.IndexAssets.Css.ToArray(),
                            ["js"] = e.IndexAssets.Js.ToArray(),
                        },
                        ["settings"] = new Dictionary<string, object>
                        {
                            ["css"] = e.SettingsAssets.Css.ToArray(),
                            ["js"] = e.SettingsAssets.Js.ToArray(),
                        },
                    },
                };
            }).ToArray();

            return new Dictionary<string, object>
            {
                ["windowId"] = windowId ?? "main",
                ["page"] = page ?? "index",
                ["plugins"] = plugins,
                ["capabilities"] = CapabilitiesDictionary(),
            };
        }
    }
}

namespace CrossPet
{
    sealed partial class Pet : Plugins.ICrossPetHost
    {
        string displayMode = "pet";
        internal bool IsCompactMode => displayMode == "compact";
        double compactW = 420, compactH = 680;

        string mainOriginId, mainOriginName, mainOriginColor;
        readonly Dictionary<string, (string json, DateTime at)> mainPluginStates =
            new Dictionary<string, (string, DateTime)>(StringComparer.Ordinal);
        readonly Dictionary<string, string> mainPluginSessions =
            new Dictionary<string, string>(StringComparer.Ordinal);
        readonly Dictionary<string, (string characterId, string json, string pose, DateTime at)> originStates =
            new Dictionary<string, (string, string, string, DateTime)>(StringComparer.Ordinal);
        readonly Dictionary<string, (string characterId, string json)> originSessions =
            new Dictionary<string, (string, string)>(StringComparer.Ordinal);
        readonly Dictionary<string, Dictionary<string, string>> originQuotas =
            new Dictionary<string, Dictionary<string, string>>(StringComparer.Ordinal);
        List<Plugins.OriginCompanionSpec> lastOriginSpecs;

        public string InstallDir => Store.Install;
        public string DataDir => Store.Data;
        public string CurrentDisplayMode => displayMode;

        void OnUi(Action action)
        {
            if (ui.CheckAccess()) action();
            else
            {
                try { ui.BeginInvoke(action); } catch { }
            }
        }

        internal string PluginBootstrapJson(string windowId, string page) =>
            Store.Json.Serialize(Plugins.PluginManager.BootstrapPayload(windowId, page));

        internal Dictionary<string, object> PluginCapabilitiesObj() =>
            Plugins.PluginManager.CapabilitiesDictionary();

        public void Log(string message) => Store.Log(message ?? "");

        public void SetDisplayMode(string mode)
        {
            var next = string.Equals(mode, "compact", StringComparison.OrdinalIgnoreCase) ? "compact" : "pet";
            OnUi(() => ApplyDisplayMode(next));
        }

        void ApplyDisplayMode(string next)
        {
            var changed = displayMode != next;
            if (changed && displayMode == "pet" && hwnd != IntPtr.Zero && dock == null)
                SavePosition();

            displayMode = next;
            scaleTimer?.Stop();
            slideTimer?.Stop();

            if (IsCompactMode)
            {
                Undock();
                CloseNotebook(false);
                if (ready) Js("window.CrossPetPluginHost?.setDisplayMode('compact')");
                ApplyCompactLayout();
            }
            else
            {
                if (ready) Js("window.CrossPetPluginHost?.setDisplayMode('pet')");
                if (hwnd != IntPtr.Zero)
                {
                    ResizeHost(Scale);
                    RestorePosition();
                    if (ready) ApplySizes(anchor: Anchor.Corner);
                    lastHitRects = null;
                    _ = UpdateHitRects();
                }
            }
            SyncCompanionWindows();
        }

        internal void ApplyCompactLayout()
        {
            if (!IsCompactMode || Host == null || hwnd == IntPtr.Zero) return;
            var dpi = Host.DpiScale;
            if (dpi <= 0) dpi = 1;
            var wa = Forms.Screen.PrimaryScreen.WorkingArea;
            compactW = 420;
            var maxH = Math.Floor(wa.Height / dpi) - 24;
            compactH = Math.Max(360, Math.Min(760, maxH));
            int w = (int)Math.Round(compactW * dpi);
            int h = (int)Math.Round(compactH * dpi);
            Host.Size = new Size(w, h);
            if (web != null) web.ZoomFactor = 1.0 * zoomFix;
            int x = wa.Right - w - (int)Math.Round(12 * dpi);
            int y = wa.Bottom - h - (int)Math.Round(12 * dpi);
            Native.MoveTo(hwnd, Math.Max(wa.Left, x), Math.Max(wa.Top, y));
            lastHitRects = null;
            if (ready) _ = UpdateHitRects();
            Raise();
        }

        public void SwitchCharacter(string characterId, string why, string via = "plugin")
        {
            if (string.IsNullOrWhiteSpace(characterId)) return;
            OnUi(() => SwitchTo(characterId, string.IsNullOrWhiteSpace(why) ? "plugin" : why, via ?? "plugin"));
        }

        public void PushCharState(string characterId, string stateJson, string originId = null, string originName = null, string originColor = null)
        {
            if (string.IsNullOrWhiteSpace(stateJson)) return;
            OnUi(() =>
            {
                var cid = ResolveCharacterOrCurrent(characterId);
                string pose = null;
                try
                {
                    if (Store.Json.DeserializeObject(stateJson) is Dictionary<string, object> d && d.TryGetValue("pose", out var pv))
                        pose = pv as string;
                }
                catch { }

                if (!string.IsNullOrEmpty(originId))
                {
                    originStates[originId] = (cid, stateJson, pose, DateTime.UtcNow);
                    var key = "origin:" + originId;
                    if (companions.TryGetValue(key, out var comp))
                    {
                        if (!string.IsNullOrEmpty(originName) || !string.IsNullOrEmpty(originColor))
                            comp.SetOriginBadge(originId, originName ?? comp.OriginName, originColor ?? comp.OriginColor);
                        if (!Paused) comp.ApplyState(stateJson, pose);
                        return;
                    }
                    if (lastOriginSpecs != null && lastOriginSpecs.Any(s => string.Equals(s.OriginId, originId, StringComparison.Ordinal)))
                        return;
                    SetMainOriginBadgeInternal(originId, originName, originColor);
                }

                if (pose != null) lastPose[cid] = (pose, DateTime.UtcNow);
                mainPluginStates[cid] = (stateJson, DateTime.UtcNow);
                dev?.Js($"logEvent({Q(cid)}, 'state', {stateJson}, {(Paused ? "true" : "false")})");
                if (!Paused && ready) Js($"applyCharState({Q(cid)}, {stateJson})");
            });
        }

        public void PushSessions(string characterId, string sessionsJson, string originId = null)
        {
            var json = string.IsNullOrWhiteSpace(sessionsJson) ? "{}" : sessionsJson;
            OnUi(() =>
            {
                var cid = ResolveCharacterOrCurrent(characterId);
                if (!string.IsNullOrEmpty(originId))
                {
                    originSessions[originId] = (cid, json);
                    var key = "origin:" + originId;
                    if (companions.TryGetValue(key, out var comp))
                    {
                        if (!Paused) comp.Js($"setSessions({Q(comp.Character)}, {json})");
                        return;
                    }
                    if (lastOriginSpecs != null && lastOriginSpecs.Any(s => string.Equals(s.OriginId, originId, StringComparison.Ordinal)))
                        return;
                }
                mainPluginSessions[cid] = json;
                if (!Paused && ready) Js($"setSessions({Q(cid)}, {json})");
            });
        }

        public void PushQuota(string characterId, string quotaJson, string originId = null)
        {
            if (string.IsNullOrWhiteSpace(characterId)) return;
            var payload = string.IsNullOrWhiteSpace(quotaJson) ? "null" : quotaJson;
            if (!string.IsNullOrWhiteSpace(originId))
            {
                OnUi(() =>
                {
                    if (!originQuotas.TryGetValue(originId, out var qmap))
                    {
                        qmap = new Dictionary<string, string>(StringComparer.Ordinal);
                        originQuotas[originId] = qmap;
                    }
                    if (payload == "null") qmap.Remove(characterId);
                    else qmap[characterId] = payload;

                    var key = "origin:" + originId;
                    if (companions.TryGetValue(key, out var comp))
                    {
                        if (comp.Quota) comp.Js($"setQuota({Q(characterId)}, {payload})");
                        else comp.Js($"setQuota({Q(characterId)}, null)");
                        return;
                    }
                    if (lastOriginSpecs != null && lastOriginSpecs.Any(s => string.Equals(s.OriginId, originId, StringComparison.Ordinal)))
                        return;
                    if (!string.IsNullOrEmpty(mainOriginId) && string.Equals(mainOriginId, originId, StringComparison.Ordinal) && ready && !Paused)
                        Js($"setQuota({Q(characterId)}, {payload})");
                });
                return;
            }
            if (Plugins.PluginManager.Capabilities.DisableLocalQuota) return;
            OnUi(() => QuotaJS(characterId, $"setQuota({Q(characterId)}, {payload})"));
        }

        public void PushWebEvent(string windowId, string eventName, string payloadJson)
        {
            if (string.IsNullOrWhiteSpace(eventName)) return;
            var payload = string.IsNullOrWhiteSpace(payloadJson) ? "null" : payloadJson;
            var code = $"window.CrossPetPluginHost?.dispatch({Q(eventName)}, {payload})";
            EvalJs(windowId, code);
        }

        public void SyncOriginCompanions(IList<Plugins.OriginCompanionSpec> specs)
        {
            var copy = specs == null ? new List<Plugins.OriginCompanionSpec>() : specs.Where(s => s != null && !string.IsNullOrWhiteSpace(s.OriginId)).ToList();
            OnUi(() =>
            {
                lastOriginSpecs = copy;
                ApplyOriginCompanions(copy);
            });
        }

        internal void ReapplyOriginCompanions()
        {
            if (lastOriginSpecs != null && lastOriginSpecs.Count > 0)
                ApplyOriginCompanions(lastOriginSpecs);
        }

        void ApplyOriginCompanions(List<Plugins.OriginCompanionSpec> copy)
        {
            if (Characters().Count == 0) LoadCharacters();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            companionTarget = Math.Max(copy.Count, companions.Count);
            foreach (var spec in copy)
            {
                var id = "origin:" + spec.OriginId;
                if (!seen.Add(id)) continue;
                var ch = Characters().Any(c => c.id == spec.CharacterId) ? spec.CharacterId : (current ?? Characters().FirstOrDefault().id ?? "claude");
                var info = new Dictionary<string, object>
                {
                    ["id"] = id,
                    ["key"] = id,
                    ["character"] = ch,
                    ["client"] = null,
                    ["quota"] = spec.Quota,
                    ["label"] = "",
                    ["originId"] = spec.OriginId,
                    ["originName"] = string.IsNullOrWhiteSpace(spec.DisplayName) ? spec.OriginId : spec.DisplayName,
                    ["originColor"] = spec.AccentColor ?? "",
                };
                if (companions.TryGetValue(id, out var existing))
                {
                    existing.Update(info);
                    continue;
                }
                try { companions[id] = new Companion(this, env, info); }
                catch (Exception e) { Store.Log("开插件副桌宠窗口失败: " + e.Message); }
            }
            foreach (var kv in companions.Where(kv => kv.Value.IsPluginManaged && !seen.Contains(kv.Key)).ToList())
                kv.Value.Close();
            SyncCompanionWindows();
        }

        public bool RegisterHotKey(int id, uint modifiers, uint vk, Action callback)
        {
            if (ui.CheckAccess()) return RegisterPluginHotKey(id, modifiers, vk, callback);
            try { return ui.Invoke(() => RegisterPluginHotKey(id, modifiers, vk, callback)); }
            catch { return false; }
        }

        public void UnregisterHotKey(int id)
        {
            OnUi(() => UnregisterPluginHotKey(id));
        }

        public void EvalJs(string windowId, string js)
        {
            if (string.IsNullOrWhiteSpace(js)) return;
            OnUi(() =>
            {
                if (string.IsNullOrEmpty(windowId) || windowId == "*")
                {
                    if (ready) Js(js);
                    foreach (var c in companions.Values) c.Js(js);
                    settings?.Js(js);
                    return;
                }
                if (windowId == "main")
                {
                    if (ready) Js(js);
                    return;
                }
                if (windowId == "settings")
                {
                    settings?.Js(js);
                    return;
                }
                if (companions.TryGetValue(windowId, out var comp) || companions.TryGetValue("origin:" + windowId, out comp))
                    comp.Js(js);
            });
        }

        public void SetDockHold(string windowId, bool hold)
        {
            OnUi(() =>
            {
                if (string.IsNullOrEmpty(windowId) || windowId == "main")
                {
                    SetPluginDockHold(hold);
                    return;
                }
                if (companions.TryGetValue(windowId, out var comp) || companions.TryGetValue("origin:" + windowId, out comp))
                    comp.SetPluginDockHold(hold);
            });
        }

        public bool TryGetWindowBounds(string windowId, out Rectangle bounds, out double dpiScale)
        {
            Rectangle resultBounds = Rectangle.Empty;
            double resultDpi = 1.0;

            bool ReadOnUi()
            {
                DirectHost target = null;
                if (string.IsNullOrEmpty(windowId) || windowId == "main")
                {
                    target = Host;
                }
                else if (companions.TryGetValue(windowId, out var comp) || companions.TryGetValue("origin:" + windowId, out comp))
                {
                    target = comp.Host;
                }

                if (target == null || target.IsDisposed || !target.IsHandleCreated) return false;
                if (!Native.GetWindowRect(target.Handle, out var r)) return false;
                var w = r.Right - r.Left;
                var h = r.Bottom - r.Top;
                if (w <= 0 || h <= 0) return false;
                resultBounds = new Rectangle(r.Left, r.Top, w, h);
                resultDpi = target.DpiScale > 0 ? target.DpiScale : 1.0;
                return true;
            }

            bool ok = false;
            try
            {
                ok = ui.CheckAccess() ? ReadOnUi() : ui.Invoke(ReadOnUi);
            }
            catch
            {
                ok = false;
            }
            bounds = ok ? resultBounds : Rectangle.Empty;
            dpiScale = ok ? resultDpi : 1.0;
            return ok;
        }

        string ResolveCharacterOrCurrent(string characterId)
        {
            if (string.IsNullOrWhiteSpace(characterId) || characterId == "current") return "current";
            return Characters().Any(c => c.id == characterId) ? characterId : "current";
        }

        public void SetMainOriginBadge(string originId, string originName, string originColor)
        {
            OnUi(() => SetMainOriginBadgeInternal(originId, originName, originColor));
        }

        void SetMainOriginBadgeInternal(string originId, string originName, string originColor)
        {
            var prevOrigin = mainOriginId;
            var nextName = string.IsNullOrWhiteSpace(originName) ? originId : originName;
            var nextColor = originColor ?? "";
            var originChanged = !string.Equals(prevOrigin, originId, StringComparison.Ordinal);
            if (!originChanged && mainOriginName == nextName && mainOriginColor == nextColor) return;
            mainOriginId = originId;
            mainOriginName = nextName;
            mainOriginColor = nextColor;
            ApplyMainOriginBadge();
            if (originChanged && ready)
            {
                var cleared = new HashSet<string>(StringComparer.Ordinal);
                foreach (var ch in Characters())
                {
                    if (cleared.Add(ch.id)) Js($"setQuota({Q(ch.id)}, null)");
                }
                if (!string.IsNullOrEmpty(current) && cleared.Add(current))
                    Js($"setQuota({Q(current)}, null)");

                if (!string.IsNullOrEmpty(originId) && originQuotas.TryGetValue(originId, out var qmap) && qmap.Count > 0)
                {
                    foreach (var kv in qmap)
                        Js($"setQuota({Q(kv.Key)}, {kv.Value})");
                }
            }
        }

        internal void ApplyMainOriginBadge()
        {
            if (!ready) return;
            if (string.IsNullOrEmpty(mainOriginId) && string.IsNullOrEmpty(mainOriginName))
            {
                Js("window.CrossPetPluginHost?.setOriginBadge(null)");
                return;
            }
            var badge = Store.Json.Serialize(new Dictionary<string, object>
            {
                ["id"] = mainOriginId ?? "",
                ["name"] = mainOriginName ?? "",
                ["color"] = mainOriginColor ?? "",
            });
            Js($"window.CrossPetPluginHost?.setOriginBadge({badge})");
        }

        internal void ReplayQuotasOnMain()
        {
            if (!ready) return;
            if (!string.IsNullOrEmpty(mainOriginId) && originQuotas.TryGetValue(mainOriginId, out var qmap))
            {
                foreach (var kv in qmap)
                    Js($"setQuota({Q(kv.Key)}, {kv.Value})");
                return;
            }
            if (Plugins.PluginManager.Capabilities.DisableLocalQuota) return;
            foreach (var code in quotaCode.OrderBy(kv => kv.Value.seq).Select(kv => kv.Value.code).ToList())
                Js(code);
        }

        internal void ReplayMainPluginState()
        {
            if (!ready || Paused) return;
            foreach (var kv in mainPluginSessions.ToList())
                Js($"setSessions({Q(kv.Key)}, {kv.Value})");
            var now = DateTime.UtcNow;
            foreach (var kv in mainPluginStates.ToList())
            {
                if ((now - kv.Value.at).TotalMinutes < 10)
                    Js($"applyCharState({Q(kv.Key)}, {kv.Value.json})");
            }
        }

        internal void FeedOriginCompanion(Companion c)
        {
            if (c == null || !c.IsPluginManaged) return;
            c.ApplyOriginBadge();
            if (Paused) return;
            if (originSessions.TryGetValue(c.OriginId, out var sess))
                c.Js($"setSessions({Q(c.Character)}, {sess.json})");
            if (originStates.TryGetValue(c.OriginId, out var st) && (DateTime.UtcNow - st.at).TotalMinutes < 10)
                c.ApplyState(st.json, st.pose);
            if (c.Quota && originQuotas.TryGetValue(c.OriginId, out var qmap) && qmap.Count > 0)
            {
                foreach (var kv in qmap)
                    c.Js($"setQuota({Q(kv.Key)}, {kv.Value})");
            }
            else
            {
                c.Js($"setQuota({Q(c.Character)}, null)");
            }
        }
    }
}
