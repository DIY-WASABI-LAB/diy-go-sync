# DIY-GO 同步端（Windows）

> DIY-GO 同步端：在 Windows 上通过 WebView2 使用 DeepSeek Harness 的轻量客户端；本机优先直连模型装载器 / DSH 插件，找不到时走 P2P 回退。

官网：https://jiemoai.work/

## 特性

- Windows 10/11 x64，C# + WebView2，内嵌完整 Harness 界面
- 连接顺序：本机 DSH 插件 18780 → 模型装载器 1237 → P2P
- WebRTC P2P 直连，无需中继
- 远程 Key 使用 DPAPI 加密保存，日志脱敏
- 本机 18780 插件请求自动读取 `%LOCALAPPDATA%\DiyGoSync\dsh-phone-cast.token`（或 `DSH_PHONE_CAST_TOKEN_FILE`）并附加 `Authorization: Bearer`，1237 入口保持原方式
- 版本：1.3.7

## 构建

- 需要 .NET Framework 4.8 与 WebView2 Runtime；
- `lib/` 下 WebView2 DLL（Microsoft.Web.WebView2.Core / WinForms / WebView2Loader）不入库，请从 NuGet 还原或放入 `lib/`；
- 运行 `build.ps1` 构建。

## 许可

有限源代码许可（源代码可见、非开源）：允许个人学习与本地非商业使用；禁止再分发、商用或修改后发布。详见 [LICENSE.txt](LICENSE.txt)。第三方 DSH 前端资源与字体适用其原始许可。