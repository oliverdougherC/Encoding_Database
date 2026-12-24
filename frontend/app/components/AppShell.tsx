"use client";

import { Aperture, ArrowUpRight, Download, Menu, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import ThemeToggle from "./ThemeToggle";
import styles from "./AppShell.module.css";

const NAV = [
  { href: "/", label: "Browse" },
  { href: "/hardware", label: "Hardware" },
  { href: "/encoders", label: "Encoders" },
  { href: "/methodology", label: "Methodology" },
];

export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "/";
  const [menuOpen, setMenuOpen] = useState(false);
  const active = (href: string) => href === "/" ? pathname === "/" : pathname.startsWith(href);

  return (
    <div className={styles.shell}>
      <a className={styles.skip} href="#main">Skip to content</a>
      <header className={styles.header}>
        <div className={styles.bar}>
          <Link className={styles.brand} href="/" onClick={() => setMenuOpen(false)} aria-label="EncodingDB home">
            <Aperture className={styles.brandMark} size={26} aria-hidden="true" /><span>EncodingDB</span>
          </Link>
          <button className={styles.menuButton} type="button" aria-label="Toggle navigation" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)} aria-controls="primary-nav">{menuOpen ? <X size={20} /> : <Menu size={20} />}</button>
          <nav id="primary-nav" className={`${styles.nav} ${menuOpen ? styles.navOpen : ""}`} aria-label="Primary navigation">
            {NAV.map((item) => <Link key={item.href} href={item.href} onClick={() => setMenuOpen(false)} aria-current={active(item.href) ? "page" : undefined} className={active(item.href) ? styles.active : ""}>{item.label}</Link>)}
          </nav>
          <div className={styles.actions}>
            <a href="https://github.com/oliverdougherC/Encoding_Database" target="_blank" rel="noreferrer">GitHub <ArrowUpRight size={14} aria-hidden="true" /></a>
            <ThemeToggle />
            <a className={styles.runButton} href="/run" aria-label="Run a benchmark"><Download size={16} aria-hidden="true" /><span>Run a benchmark</span></a>
          </div>
        </div>
      </header>
      <main id="main" className={styles.main}>{children}</main>
      <footer className={styles.footer}><span>EncodingDB · public, reproducible encoding data</span><span>Measurements are observations, not recommendations.</span></footer>
    </div>
  );
}
