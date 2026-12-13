/**
 * 安装器负载格式。
 *
 * 布局：`[安装器 exe][zip 负载][footer 24 字节]`
 * footer 依次是：offset(u64 LE)、size(u64 LE)、magic `LYRA_IN1`。
 * offset 指向 zip 起始，size 是 zip 长度；读取时校验两者都落在文件内，
 * 防止一个被截断/拼接错误的 exe 读到任意偏移。
 *
 * 解压阶段所有路径都过 `enclosed_name()`，拒绝 `..\` 和绝对路径，
 * 避免恶意/损坏的 zip 把文件写到安装目录之外。
 */
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use zip::ZipArchive;

// footer 固定 24 字节：两个 u64 + 8 字节 magic。
const FOOTER_SIZE: u64 = 24;
const MAGIC: &[u8; 8] = b"LYRA_IN1";

/** 负载在 exe 中的位置与长度；`end()` 是 zip 结束偏移（不含 footer）。 */
#[derive(Clone, Copy, Debug)]
pub struct Payload {
    pub offset: u64,
    pub size: u64,
}

impl Payload {
    /** 负载结束位置；footer 从这里开始。 */
    pub fn end(&self) -> u64 {
        self.offset + self.size
    }
}

/**
 * 从 exe 尾部读 footer 并校验。
 * 先检查文件至少能放下 footer，再检查 magic，最后用 checked_add 防溢出，
 * 并确认 `[offset, end)` 完全位于 footer 之前。
 */
pub fn read_payload(exe: &Path) -> io::Result<Payload> {
    let mut file = File::open(exe)?;
    let len = file.metadata()?.len();
    if len < FOOTER_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "安装器缺少内置负载（文件太短）",
        ));
    }
    file.seek(SeekFrom::End(-(FOOTER_SIZE as i64)))?;
    let mut footer = [0u8; FOOTER_SIZE as usize];
    file.read_exact(&mut footer)?;
    if &footer[16..24] != MAGIC {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "安装器缺少内置负载（magic 不匹配）",
        ));
    }
    let offset = u64::from_le_bytes(footer[0..8].try_into().unwrap());
    let size = u64::from_le_bytes(footer[8..16].try_into().unwrap());
    let end = offset
        .checked_add(size)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "安装器内置负载范围无效"))?;
    if offset < FOOTER_SIZE || end > len - FOOTER_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "安装器内置负载范围无效",
        ));
    }
    Ok(Payload { offset, size })
}

/**
 * 把 exe 内的 zip 复制到临时文件。
 * 1MB 缓冲兼顾吞吐与内存；每次读到的字节数可能小于 want，必须按 read 累加，
 * 否则进度会跳变，最后还可能漏拷。EOF 提前出现视为负载损坏。
 */
pub fn copy_payload<F>(
    exe: &Path,
    payload: Payload,
    destination: &Path,
    mut progress: F,
) -> io::Result<()>
where
    F: FnMut(u64, u64),
{
    let mut source = File::open(exe)?;
    source.seek(SeekFrom::Start(payload.offset))?;
    let mut target = File::create(destination)?;
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut copied = 0u64;
    while copied < payload.size {
        let want = ((payload.size - copied) as usize).min(buffer.len());
        let read = source.read(&mut buffer[..want])?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "安装器内置负载被截断",
            ));
        }
        target.write_all(&buffer[..read])?;
        copied += read as u64;
        progress(copied, payload.size);
    }
    target.flush()?;
    Ok(())
}

/** 解压统计：文件数用于完成页/日志，bytes 是解压后总字节（用于注册表 EstimatedSize）。 */
pub struct ExtractSummary {
    pub files: u64,
    pub bytes: u64,
}

/**
 * 解压 zip 到目标目录。
 *
 * 两遍扫描：第一遍只累加 `entry.size()` 得到总字节，第二遍真正解压并回报进度。
 * 这样进度条在开始写第一块之前就知道分母，不会出现「先 0% 再突然 100%」。
 * 取消标志在文件之间和块之间都检查，保证大文件也能及时停下。
 */
pub fn extract_payload<F>(
    zip_path: &Path,
    target: &Path,
    cancel: &AtomicBool,
    mut progress: F,
) -> Result<ExtractSummary, String>
where
    F: FnMut(&str, u64, u64),
{
    let file = File::open(zip_path).map_err(|e| format!("打开安装负载失败：{e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("读取安装负载失败：{e}"))?;

    let mut total = 0u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|e| format!("读取安装清单失败：{e}"))?;
        total = total.saturating_add(entry.size());
    }

    let mut done = 0u64;
    let mut files = 0u64;
    for index in 0..archive.len() {
        if cancel.load(Ordering::Relaxed) {
            return Err("安装已取消".into());
        }

        let mut entry = archive
            .by_index(index)
            .map_err(|e| format!("读取安装文件失败：{e}"))?;
        let Some(relative) = entry.enclosed_name() else {
            // zip slip 防护：绝对路径、盘符、`..` 都会被拒绝。
            return Err(format!("安装负载包含非法路径：{}", entry.name()));
        };
        let output = target.join(&relative);

        if entry.is_dir() {
            std::fs::create_dir_all(&output)
                .map_err(|e| format!("创建目录失败 {}：{e}", output.display()))?;
            continue;
        }

        if let Some(parent) = output.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建目录失败 {}：{e}", parent.display()))?;
        }

        let mut writer = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&output)
            .map_err(|e| format!("写入文件失败 {}：{e}", output.display()))?;

        let mut buffer = vec![0u8; 256 * 1024];
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err("安装已取消".into());
            }
            let read = entry
                .read(&mut buffer)
                .map_err(|e| format!("读取安装文件失败 {}：{e}", relative.display()))?;
            if read == 0 {
                break;
            }
            writer
                .write_all(&buffer[..read])
                .map_err(|e| format!("写入文件失败 {}：{e}", output.display()))?;
            done = done.saturating_add(read as u64);
            progress(&relative.to_string_lossy(), done, total);
        }
        writer
            .flush()
            .map_err(|e| format!("写入文件失败 {}：{e}", output.display()))?;
        files += 1;
    }

    Ok(ExtractSummary {
        files,
        bytes: total,
    })
}

/**
 * 打包：`base`（空壳安装器） + `payload`（zip） + footer。
 * 禁止 output 覆盖任一输入；先复制两个文件，再写 footer，最后 flush。
 */
pub fn append_payload(base: &Path, payload: &Path, output: &Path) -> io::Result<()> {
    if output == base || output == payload {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "输出文件不能覆盖基础安装器或负载",
        ));
    }
    let mut base_file = File::open(base)?;
    let base_len = base_file.metadata()?.len();
    let mut payload_file = File::open(payload)?;
    let payload_len = payload_file.metadata()?.len();

    let mut target = File::create(output)?;
    io::copy(&mut base_file, &mut target)?;
    io::copy(&mut payload_file, &mut target)?;
    target.write_all(&base_len.to_le_bytes())?;
    target.write_all(&payload_len.to_le_bytes())?;
    target.write_all(MAGIC)?;
    target.flush()?;
    Ok(())
}

/** 临时 zip 路径带 pid：同一台机器同时跑两个安装器时不会互相覆盖。 */
pub fn payload_file_name() -> PathBuf {
    std::env::temp_dir().join(format!("lyra-payload-{}.zip", std::process::id()))
}
