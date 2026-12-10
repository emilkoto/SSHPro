//! Language of the messages the core shows to the user.
//!
//! Each message carries its Spanish and English text where it is produced
//! and [`tr`] (or `trf!` for formatted ones) picks one at that moment, so
//! there is no catalogue to keep in step. Spanish is the default.

use std::sync::atomic::{AtomicU8, Ordering};

use serde::Deserialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Es,
    En,
}

static CURRENT: AtomicU8 = AtomicU8::new(0);

pub fn set_language(language: Language) {
    CURRENT.store(language as u8, Ordering::Relaxed);
}

pub fn language() -> Language {
    match CURRENT.load(Ordering::Relaxed) {
        1 => Language::En,
        _ => Language::Es,
    }
}

/// Picks the text for the current language.
pub fn tr<'a>(es: &'a str, en: &'a str) -> &'a str {
    pick(language(), es, en)
}

/// Picks the text for `language`. [`tr`] without the global.
pub fn pick<'a>(language: Language, es: &'a str, en: &'a str) -> &'a str {
    match language {
        Language::Es => es,
        Language::En => en,
    }
}

/// `format!` in the current language: takes the Spanish and the English
/// format strings, then the arguments both share.
#[macro_export]
macro_rules! trf {
    ($es:literal, $en:literal $(,)?) => {
        match $crate::i18n::language() {
            $crate::i18n::Language::Es => format!($es),
            $crate::i18n::Language::En => format!($en),
        }
    };
    ($es:literal, $en:literal, $($arg:tt)*) => {
        match $crate::i18n::language() {
            $crate::i18n::Language::Es => format!($es, $($arg)*),
            $crate::i18n::Language::En => format!($en, $($arg)*),
        }
    };
}

/// English for the nouns carried by `CoreError::NotFound`, which are written
/// in Spanish where the error is produced.
pub fn noun(language: Language, es: &'static str) -> &'static str {
    if language == Language::Es {
        return es;
    }
    match es {
        "clave" => "key",
        "categoría" => "category",
        "categoría superior" => "parent category",
        "team personal" => "personal team",
        "sesión" => "session",
        "sesión SFTP" => "SFTP session",
        "usuario" => "user",
        "miembro" => "member",
        // "host", "team" and "endpoint" read the same in both languages.
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_by_language() {
        assert_eq!(pick(Language::Es, "hola", "hello"), "hola");
        assert_eq!(pick(Language::En, "hola", "hello"), "hello");
    }

    #[test]
    fn nouns_are_translated_only_in_english() {
        for es in [
            "clave",
            "categoría",
            "categoría superior",
            "team personal",
            "sesión",
            "sesión SFTP",
            "usuario",
            "miembro",
        ] {
            assert_eq!(noun(Language::Es, es), es);
            assert_ne!(noun(Language::En, es), es);
        }
        assert_eq!(noun(Language::En, "host"), "host");
    }
}
