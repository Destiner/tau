fn main() {
    println!("cargo:rustc-check-cfg=cfg(dev, tau_isolated)");
    // The standalone preview always uses fixtures, even in optimized builds.
    if !cfg!(feature = "gpui-app") {
        println!("cargo:rustc-cfg=dev");
        println!("cargo:rustc-cfg=tau_isolated");
    }
}
