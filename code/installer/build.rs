/**
 * Lyra · build
 *
 * 安装器构建脚本：定位 Windows SDK 的 rc.exe，编译图标、manifest 与版本资源；找不到时只告警，不阻断开发构建。
 *
 * 维护提示：这里涉及 Win32/文件系统边界，修改后至少跑 cargo fmt、clippy 与静默安装回归。
 */
use std::env;
use std::path::PathBuf;
use std::process::Command;

/// 按优先级找 rc.exe：
/// 1. `RC_EXE` 显式覆盖（CI / 特殊 SDK 安装）；
/// 2. PATH 里的任意 rc.exe；
/// 3. `Windows Kits\10\bin\<版本>\x64\rc.exe`，多版本时取字典序最大（通常最新）。
///
/// 找不到不报错：资源缺失只影响图标/清单，不影响安装器本体编译。
fn find_rc() -> Option<PathBuf> {
    if let Ok(path) = env::var("RC_EXE") {
        let p = PathBuf::from(path);
        if p.is_file() {
            return Some(p);
        }
    }

    if let Ok(path) = env::var("PATH") {
        for dir in env::split_paths(&path) {
            let candidate = dir.join("rc.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    let mut roots = Vec::new();
    for key in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Ok(base) = env::var(key) {
            roots.push(
                PathBuf::from(base)
                    .join("Windows Kits")
                    .join("10")
                    .join("bin"),
            );
        }
    }

    let mut versions = Vec::new();
    for root in roots {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let candidate = path.join("x64").join("rc.exe");
                if candidate.is_file() {
                    versions.push(candidate);
                }
            }
        }
    }
    versions.sort();
    versions.pop()
}

fn main() {
    println!("cargo:rerun-if-changed=assets/app.rc");
    println!("cargo:rerun-if-changed=assets/app.manifest");
    println!("cargo:rerun-if-changed=assets/app.ico");

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let assets = manifest_dir.join("assets");
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let res = out_dir.join("lyra-setup.res");

    let Some(rc) = find_rc() else {
        println!("cargo:warning=rc.exe not found; building without installer icon/manifest");
        return;
    };

    let status = Command::new(&rc)
        .current_dir(&assets)
        .arg("/nologo")
        .arg("/fo")
        .arg(&res)
        .arg("app.rc")
        .status();

    match status {
        Ok(s) if s.success() && res.is_file() => {
            println!("cargo:rustc-link-arg-bins={}", res.display());
        }
        Ok(s) => {
            println!("cargo:warning=rc.exe exited with {s}; installer will have no embedded icon")
        }
        Err(err) => println!("cargo:warning=failed to run rc.exe: {err}"),
    }
}
