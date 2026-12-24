import { NextRequest, NextResponse } from "next/server";

// Keep the destination fixed and let the browser perform the search.
// No third-party requests or HTML parsing on the application server.
export function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const query = params.get("q")?.trim();
  if (!query) return NextResponse.redirect("https://www.techpowerup.com/");
  if (query.length > 200) return NextResponse.json({ error: "Search too long" }, { status: 400 });

  const kind = params.get("kind")?.toLowerCase() === "cpu" ? "cpu" : "gpu";
  const target = new URL(`https://www.techpowerup.com/${kind}-specs/`);
  target.searchParams.set("q", query);
  return NextResponse.redirect(target);
}
