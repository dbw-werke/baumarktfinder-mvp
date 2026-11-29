import Image from "next/image";
import Link from "next/link";
import styles from "./SiteFooter.module.css";

export default function SiteFooter() {
  return (
    <footer className={styles.footer}>
      <div className={styles.inner}>
        <Link className={`brand ${styles.brand}`} href="/" prefetch={false}>
          <span className="brandIcon" aria-hidden="true">
            <Image src="/baumarktfinder-logo.png" alt="" width={40} height={40} sizes="(max-width: 600px) 34px, 40px" />
          </span>
          <span>BAUMARKT</span><strong>FINDER</strong>
        </Link>
        <p className={styles.slogan}>Spare Zeit. Spare Geld.</p>
        <div className={styles.divider} />
        <nav className={styles.links} aria-label="Rechtliches und Kontakt">
          <Link href="/impressum" prefetch={false}>Impressum</Link>
          <span aria-hidden="true">|</span>
          <Link href="/datenschutz" prefetch={false}>Datenschutz</Link>
          <span aria-hidden="true">|</span>
          <Link href="/kontakt" prefetch={false}>Kontakt</Link>
        </nav>
        <p className={styles.copyright}>© 2026 Baumarktfinder</p>
      </div>
    </footer>
  );
}
