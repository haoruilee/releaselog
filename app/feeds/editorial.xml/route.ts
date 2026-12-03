import { unstable_noStore as noStore } from "next/cache";
import { buildEditorialAtomFeed } from "@/lib/atom-feed";
import { listPublishedEditorialArticles } from "@/lib/editorial-store";

export async function GET() {
  if (
    process.env.STATIC_EXPORT !== "1" &&
    process.env.NEXT_PUBLIC_USE_SERVER_DATA !== "0"
  ) {
    noStore();
  }
  const articles = await listPublishedEditorialArticles();
  const xml = buildEditorialAtomFeed({
    title: "ReleaseLog — Guides & Analysis",
    subtitle:
      "Original AI release commentary, cadence data briefings, developer guides, and project field notes.",
    feedPath: "/feeds/editorial.xml",
    articles,
  });
  return new Response(xml, {
    headers: {
      "Content-Type": "application/atom+xml; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=60",
    },
  });
}
