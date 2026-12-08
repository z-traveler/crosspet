using System.Collections;
using System.Linq;

namespace CrossPet
{
    /// <summary>主桌宠贴边时，哪些状态算「她的活」（算的才让她跑出来）。和 macOS 版 App.dockCounts 一致</summary>
    static class DockRule
    {
        /// <summary>只有一只时谁干活都跑出来；多桌宠时别的 AI 有自己那只，她只看自己的、没有对应角色的模型（current，由她演）、
        /// 她代演的（character.json 的 reactTo，见 web/stand-in.js）。
        /// 1.4.1 用户反馈：GPT、Claude 干活，贴着边的 DeepSeek 也跑出来站着</summary>
        public static bool Counts(string id, string current, bool multi, object reactTo)
        {
            if (!multi || id == current || id == "current") return true;
            if (reactTo is string s) return s == "*" || s == id;
            return reactTo is IEnumerable list && list.OfType<string>().Contains(id);
        }

        /// <summary>松手时贴不贴边、贴当前显示器的哪一边（null = 不贴）。按人物那块的宽算：画布因为文字变宽时不该更容易贴边</summary>
        public static string EdgeSide(int winLeft, int winWidth, int waLeft, int waRight, double baseWidth, double pageW)
        {
            int mid = winLeft + winWidth / 2;
            double reach = winWidth * (baseWidth / pageW) * 0.3;
            if (mid - waLeft < reach) return "left";
            if (waRight - mid < reach) return "right";
            return null;
        }

        /// <summary>贴边拖动时向屏幕内侧拉出超过阈值才脱停，纵向拖动保留在当前边缘滑轨上</summary>
        public static bool ShouldPullOut(string side, int dx, double dpiScale)
        {
            int inward = side == "left" ? dx : side == "right" ? -dx : 0;
            int threshold = (int)System.Math.Round(48 * System.Math.Max(0.5, dpiScale));
            return inward >= threshold;
        }
    }
}
