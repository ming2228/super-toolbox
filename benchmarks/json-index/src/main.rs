fn main() {
    if let Err(e) = json_preflight::native() {
        eprintln!("{e}");
        std::process::exit(1)
    }
}
