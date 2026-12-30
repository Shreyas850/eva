use base64::Engine;
use std::process::Command;

/// Screen capture using OS-native tools (no native capture crates):
///  - macOS:  screencapture
///  - Windows: PowerShell System.Drawing
///  - Linux:  scrot → gnome-screenshot → ImageMagick import (first available)
/// Returns a PNG data URL for vision models.

pub struct Screenshot {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
}

pub fn primary_size() -> (i32, i32) {
    // Best-effort primary display size per platform.
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("system_profiler").args(["SPDisplaysDataType"]).output() {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if line.contains("Resolution:") {
                    let parts: Vec<&str> = line.split_whitespace().collect();
                    if parts.len() >= 4 {
                        if let (Ok(w), Ok(h)) = (parts[1].parse(), parts[3].parse()) {
                            return (w, h);
                        }
                    }
                }
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(out) = Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $s=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; \"$($s.Width)x$($s.Height)\""])
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some((w, h)) = text.trim().split_once('x') {
                if let (Ok(w), Ok(h)) = (w.parse(), h.parse()) {
                    return (w, h);
                }
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(out) = Command::new("xdotool").args(["getdisplaygeometry"]).output() {
            let text = String::from_utf8_lossy(&out.stdout);
            let parts: Vec<&str> = text.split_whitespace().collect();
            if parts.len() >= 2 {
                if let (Ok(w), Ok(h)) = (parts[0].parse(), parts[1].parse()) {
                    return (w, h);
                }
            }
        }
    }
    (1920, 1080)
}

/// Convert normalized 0–1000 coords (model space) to screen pixels.
pub fn to_pixels(nx: f64, ny: f64) -> (i32, i32) {
    let (w, h) = primary_size();
    (((nx / 1000.0) * w as f64).round() as i32, ((ny / 1000.0) * h as f64).round() as i32)
}

pub fn capture_screen() -> Result<Screenshot, String> {
    let path = std::env::temp_dir().join(format!("eva-shot-{}.png", std::process::id()));

    #[cfg(target_os = "macos")]
    {
        let out = Command::new("screencapture")
            .args(["-x", "-t", "png", &path.to_string_lossy()])
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err("screencapture failed (check Screen Recording permission)".into());
        }
    }
    #[cfg(target_os = "windows")]
    {
        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $s=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap $s.Width,$s.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($s.Location,[System.Drawing.Point]::Empty,$s.Size); $bmp.Save('{}',[System.Drawing.Imaging.ImageFormat]::Png)",
            path.to_string_lossy().replace('\'', "''")
        );
        let out = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(format!("PowerShell capture failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
    }
    #[cfg(target_os = "linux")]
    {
        let p = path.to_string_lossy().to_string();
        let attempts: Vec<Vec<&str>> = vec![
            vec!["scrot", &p],
            vec!["gnome-screenshot", "-f", &p],
            vec!["import", "-window", "root", &p],
        ];
        let mut ok = false;
        for a in attempts {
            if let Ok(out) = Command::new(a[0]).args(&a[1..]).output() {
                if out.status.success() && path.exists() {
                    ok = true;
                    break;
                }
            }
        }
        if !ok {
            return Err("No screenshot tool found. Install scrot or gnome-screenshot.".into());
        }
    }

    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&path);
    let (w, h) = png_size(&bytes).unwrap_or_else(|| {
        let (pw, ph) = primary_size();
        (pw as u32, ph as u32)
    });
    Ok(Screenshot {
        data_url: format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)),
        width: w,
        height: h,
    })
}

/// Read (width, height) from PNG IHDR header bytes.
fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[0..4] != b"\x89PNG" {
        return None;
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((w, h))
}

pub fn list_displays() -> Vec<serde_json::Value> {
    let (w, h) = primary_size();
    vec![serde_json::json!({
        "index": 0, "id": 0, "label": "Primary display",
        "width": w, "height": h, "primary": true
    })]
}
