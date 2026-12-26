/**
 * lyra-pack 独立入口：真正的打包逻辑在 `lyra_setup::pack`，
 * 这样 `lyra-setup.exe --pack ...` 可以复用同一份实现。
 */
use lyra_setup::pack;

/** 入口：错误统一打印到 stderr 并以 1 退出，方便构建脚本判断。 */
fn main() {
    if let Err(err) = pack::run_from(std::env::args().skip(1).collect()) {
        eprintln!("lyra-pack: {err}");
        std::process::exit(1);
    }
}