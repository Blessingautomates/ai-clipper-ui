import Link from "next/link";

export default function NotFound() {
  return (
    <div className="auth-loading flex-col p-6 text-center gap-4">
      <span className="eyebrow accent">A LITTLE OFF SCRIPT</span>
      <h1 className="text-3xl font-bold text-[#0B0B0F]">This scene is missing.</h1>
      <p className="text-sm text-[#68616A]">404 · The page you’re looking for doesn’t exist.</p>
      <Link href="/" className="button button-primary">
        Back to the studio
      </Link>
    </div>
  );
}
