/**
 * lyra-pack：把应用目录压成 zip，写入卸载器，再追加到基础安装器末尾。
 *
 * 参数既可写 `--base x`，也可按位置顺序给 base/payload/output；
 * 卸载器必须单独传入，打包时会以 `uninstall.exe` 放在 zip 根目录。
 * 遍历目录时先排序，保证同一份输入每次产出稳定（便于比对哈希）。
 */
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use lyra_setup::archive;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

/** 入口：错误统一打印到 stderr 并以 1 退出，方便构建脚本判断。 */
fn main() {
    if let Err(err) = run() {
        eprintln!("lyra-pack: {err}");
        std::process::exit(1);
    }
}

/**
 * 解析参数并执行打包。
 * 四个输入都必填；路径存在性在开始压缩前一次性检查，避免压到一半才报错。
 */
fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut base: Option<PathBuf> = None;
    let mut payload: Option<PathBuf> = None;
    let mut output: Option<PathBuf> = None;
    let mut uninstaller: Option<PathBuf> = None;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--base" | "-b" => base = args.next().map(PathBuf::from),
            "--payload" | "-p" => payload = args.next().map(PathBuf::from),
            "--output" | "-o" => output = args.next().map(PathBuf::from),
            "--uninstaller" | "-u" => uninstaller = args.next().map(PathBuf::from),
            "--help" | "-h" => {
                print_help();
                return Ok(());
            }
            other => {
                if base.is_none() {
                    base = Some(PathBuf::from(other));
                } else if payload.is_none() {
                    payload = Some(PathBuf::from(other));
                } else if output.is_none() {
                    output = Some(PathBuf::from(other));
                } else {
                    return Err(format!("多余的参数：{other}").into());
                }
            }
        }
    }

    let base = base.ok_or("缺少基础安装器路径（--base）")?;
    let payload = payload.ok_or("缺少应用目录（--payload）")?;
    let output = output.ok_or("缺少输出路径（--output）")?;
    let uninstaller = uninstaller.ok_or("缺少卸载器路径（--uninstaller）")?;
    if !base.is_file() {
        return Err(format!("基础安装器不存在：{}", base.display()).into());
    }
    if !payload.is_dir() {
        return Err(format!("应用目录不存在：{}", payload.display()).into());
    }
    if !uninstaller.is_file() {
        return Err(format!("卸载器不存在：{}", uninstaller.display()).into());
    }

    let temp = std::env::temp_dir().join(format!("lyra-pack-{}.zip", std::process::id()));
    println!("打包应用目录：{}", payload.display());
    create_zip(&payload, &uninstaller, &temp)?;
    println!("写入安装器：{}", output.display());
    archive::append_payload(&base, &temp, &output)?;
    let _ = fs::remove_file(&temp);
    let size = fs::metadata(&output)?.len();
    println!("完成：{}（{} 字节）", output.display(), size);
    Ok(())
}

fn print_help() {
    println!(
        "lyra-pack --base <setup.exe> --payload <app-dir> --uninstaller <uninstall.exe> --output <setup-with-payload.exe>\n\
         把应用目录压成 zip，并追加到基础安装器末尾。卸载器会被写成包内的 uninstall.exe。"
    );
}

/**
 * 创建 payload zip。
 * 第一项固定是 `uninstall.exe`；其余按 root 下的相对路径写入，分隔符统一成 `/`
 * （zip 规范），Windows 路径反斜杠不能直接进包。
 * 目录先 add_directory 再入栈，保证空目录也能被保留。
 */
fn create_zip(root: &Path, uninstaller: &Path, output: &Path) -> io::Result<()> {
    let file = File::create(output)?;
    let mut zip = ZipWriter::new(file);
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o755);
    let mut count = 0u64;

    zip.start_file("uninstall.exe", options)?;
    let mut uninstall = File::open(uninstaller)?;
    io::copy(&mut uninstall, &mut zip)?;
    count += 1;

    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let mut entries: Vec<_> = fs::read_dir(&dir)?.flatten().collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            let relative = path.strip_prefix(root).map_err(io::Error::other)?;
            let name = relative
                .components()
                .map(|component| component.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            if path.is_dir() {
                zip.add_directory(format!("{name}/"), options)?;
                stack.push(path);
            } else if path.is_file() {
                zip.start_file(name, options)?;
                let mut source = File::open(&path)?;
                io::copy(&mut source, &mut zip)?;
                count += 1;
                if count.is_multiple_of(25) {
                    print!("\r已写入 {count} 个文件…");
                    io::stdout().flush()?;
                }
            }
        }
    }
    zip.finish()?;
    println!("\r已写入 {count} 个文件。");
    Ok(())
}
