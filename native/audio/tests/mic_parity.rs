//! The mic front and the ceiling in Rust against the TypeScript kernels' own output (build/mic-fixtures.ts wrote
//! the fixtures by running core/audio/chain.ts): the same signals in, the same samples out, so a mic sounds the
//! same on either engine.

use ec_audio::micdsp::{Ceiling, FrontParams, MicFront};
use serde_json::Value;
use std::path::PathBuf;

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mic")
}
fn f32s(name: &str) -> Vec<f32> {
    let b = std::fs::read(dir().join(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
    b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}
/// How far apart two runs are: the largest difference, and that as dB under the loudest sample.
fn apart(a: &[f32], b: &[f32]) -> (f32, f64) {
    let worst = a.iter().zip(b).map(|(x, y)| (x - y).abs()).fold(0f32, f32::max);
    let top = b.iter().map(|v| v.abs()).fold(0f32, f32::max).max(1e-9);
    (worst, 20.0 * ((worst as f64 + 1e-30) / top as f64).log10())
}

#[test]
fn the_mic_front_and_the_ceiling_match_the_typescript_kernels_sample_for_sample() {
    let cases: Value = serde_json::from_str(&std::fs::read_to_string(dir().join("cases.json")).unwrap()).unwrap();
    let mut seen = 0;
    for c in cases.as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let sr = c["sr"].as_f64().unwrap();
        let inp = f32s(&format!("{name}.in.f32"));
        let want = f32s(&format!("{name}.out.f32"));
        let got = if c["kind"] == "front" {
            let p = FrontParams::over(&FrontParams::default(), &c["set"]);
            let mut k = MicFront::new(sr, &p);
            let at = c.get("at").and_then(Value::as_u64).map(|a| a as usize).unwrap_or(inp.len());
            let mut out = vec![0f32; inp.len()];
            k.process(&inp[..at], &mut out[..at]);
            if at < inp.len() {
                k.set(&FrontParams::over(&k.p, &c["then"]));
                k.process(&inp[at..], &mut out[at..]);
            }
            out
        } else {
            let mut k = Ceiling::new(sr, c["set"]["db"].as_f64().unwrap());
            let n = inp.len() / 2;
            let (mut l, mut r): (Vec<f32>, Vec<f32>) = (0..n).map(|i| (inp[2 * i], inp[2 * i + 1])).unzip();
            k.process(&mut l, &mut r);
            (0..n).flat_map(|i| [l[i], r[i]]).collect()
        };
        assert_eq!(got.len(), want.len(), "{name}");
        let (worst, db) = apart(&got, &want);
        // (the arithmetic is the same in f64 on both sides: they differ only in a last bit here and there)
        assert!(db < -100.0, "{name}: the Rust and the TypeScript differ by {worst} at worst ({db:.1} dB under the loudest sample)");
        seen += 1;
    }
    assert!(seen >= 7, "{seen} cases");
}
