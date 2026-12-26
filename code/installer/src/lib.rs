/**
 * Lyra · lib
 *
 * 安装器库入口：把 archive、install、ui、win32 四个模块暴露给三个二进制目标。
 *
 * 维护提示：这里涉及 Win32/文件系统边界，修改后至少跑 cargo fmt、clippy 与静默安装回归。
 */
pub mod archive;
pub mod install;
pub mod pack;
pub mod ui;
pub mod win32;
