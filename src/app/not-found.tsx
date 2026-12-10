import Link from "next/link";

export default function NotFound() {
  return (
    <main
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        padding: 24,
        textAlign: "center",
      }}
    >
      <h1 style={{ fontSize: "1.5rem", fontWeight: 700 }}>Page not found</h1>
      <p style={{ color: "var(--color-ink-tertiary)" }}>
        The page you are looking for does not exist or has moved.
      </p>
      <Link href="/" className="btn btn-primary">
        Go to home
      </Link>
    </main>
  );
}
