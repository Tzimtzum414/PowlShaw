pub fn candidates(input: &str) -> Vec<String> {
    let word = input
        .replace('\u{ad}', "")
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase();
    if word.is_empty() {
        return vec![];
    }
    let w = word.as_str();
    let mut out = vec![word.clone()];
    let mut add = |v: String| {
        if !v.is_empty() && !out.contains(&v) {
            out.push(v)
        }
    };
    let irregular = match w {
        "was" | "were" | "am" | "is" | "are" | "been" => "be",
        "went" | "gone" => "go",
        "ran" => "run",
        "bought" => "buy",
        "brought" => "bring",
        "thought" => "think",
        "saw" | "seen" => "see",
        "wrote" | "written" => "write",
        "took" | "taken" => "take",
        "had" | "has" => "have",
        "ate" | "eaten" => "eat",
        "made" => "make",
        "did" | "done" => "do",
        "came" => "come",
        "said" => "say",
        "knew" | "known" => "know",
        "found" => "find",
        "felt" => "feel",
        "gave" | "given" => "give",
        "got" | "gotten" => "get",
        "better" | "best" => "good",
        "worse" | "worst" => "bad",
        "children" => "child",
        "mice" => "mouse",
        "men" => "man",
        "women" => "woman",
        "feet" => "foot",
        "teeth" => "tooth",
        "spoke" | "spoken" => "speak",
        "flew" | "flown" => "fly",
        "left" => "leave",
        _ => "",
    };
    add(irregular.into());
    for tail in ["ies", "ied", "ier", "iest"] {
        if let Some(stem) = w.strip_suffix(tail) {
            add(format!("{stem}y"))
        }
    }
    for tail in ["s", "es", "ed", "ing", "er", "est"] {
        if let Some(stem) = w.strip_suffix(tail).filter(|s| s.len() >= 2) {
            add(stem.into());
            if !tail.ends_with('s') {
                add(format!("{stem}e"));
                let mut chars = stem.chars().rev();
                if let Some(last) = chars.next()
                    && last.is_ascii_alphabetic()
                    && chars.next() == Some(last)
                {
                    add(stem[..stem.len() - 1].into());
                }
            }
        }
    }
    out
}
#[test]
fn forms() {
    for (word, base) in [
        ("…Run\u{ad}ning!", "run"),
        ("biggest", "big"),
        ("wrote", "write"),
        ("studied", "study"),
        ("tries", "try"),
        ("boxes", "box"),
        ("faster", "fast"),
    ] {
        assert!(candidates(word).contains(&base.to_owned()))
    }
}
