import { Monitor, Moon, MoreVertical, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { UIText } from "../data/i18n";
import type { Lang, ThemeMode } from "../engine/types";

interface Props {
  lang: Lang;
  onChangeLang: (lang: Lang) => void;
  theme: ThemeMode;
  onChangeTheme: (theme: ThemeMode) => void;
  t: UIText;
}

export function TopMenu({ lang, onChangeLang, theme, onChangeTheme, t }: Props) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  return (
    <div className="menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className="icon-btn"
        aria-label="Menu"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="top-menu-button"
        onClick={() => setOpen((v) => !v)}
      >
        <MoreVertical size={18} />
      </button>

      {open && (
        <div className="menu-popover" role="menu" data-testid="top-menu-popover">
          <div>
            <div className="menu-section-label">{t.menuLang}</div>
            <div className="segmented cols-2">
              <button
                type="button"
                className={`seg-btn ${lang === "zh" ? "active" : ""}`}
                data-testid="lang-opt-zh"
                onClick={() => {
                  onChangeLang("zh");
                  setOpen(false);
                }}
              >
                中文
              </button>
              <button
                type="button"
                className={`seg-btn ${lang === "en" ? "active" : ""}`}
                data-testid="lang-opt-en"
                onClick={() => {
                  onChangeLang("en");
                  setOpen(false);
                }}
              >
                English
              </button>
            </div>
          </div>

          <div className="divider" />

          <div>
            <div className="menu-section-label">{t.menuTheme}</div>
            <div className="segmented cols-3">
              <button
                type="button"
                className={`seg-btn ${theme === "system" ? "active" : ""}`}
                onClick={() => onChangeTheme("system")}
              >
                <Monitor size={13} />
                {t.themeSystem}
              </button>
              <button
                type="button"
                className={`seg-btn ${theme === "light" ? "active" : ""}`}
                onClick={() => onChangeTheme("light")}
              >
                <Sun size={13} />
                {t.themeLight}
              </button>
              <button
                type="button"
                className={`seg-btn ${theme === "dark" ? "active" : ""}`}
                onClick={() => onChangeTheme("dark")}
              >
                <Moon size={13} />
                {t.themeDark}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
