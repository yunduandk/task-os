fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=native/notifications.m");
    println!("cargo:rerun-if-changed=native/notifications.h");

    #[cfg(target_os = "macos")]
    {
        cc::Build::new()
            .file("native/notifications.m")
            .flag("-fobjc-arc")
            .compile("taskos_notifications");

        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
    }

    tauri_build::build()
}
