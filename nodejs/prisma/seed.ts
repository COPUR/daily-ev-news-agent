import { PrismaClient, SourceType } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const defaults = [
    {
      sourceType: SourceType.rss,
      name: "Electrek RSS",
      enabled: true,
      priority: 40,
      pollingMinutes: 180,
      tagsJson: JSON.stringify(["EV", "Battery"]),
      configJson: JSON.stringify({ url: "https://electrek.co/feed/" }),
      authJson: null,
    },
    {
      sourceType: SourceType.rss,
      name: "InsideEVs RSS",
      enabled: true,
      priority: 45,
      pollingMinutes: 180,
      tagsJson: JSON.stringify(["EV", "SDV"]),
      configJson: JSON.stringify({ url: "https://insideevs.com/rss/" }),
      authJson: null,
    },
    {
      sourceType: SourceType.scrape,
      name: "ICCT Publications (Scrape)",
      enabled: true,
      priority: 30,
      pollingMinutes: 720,
      tagsJson: JSON.stringify(["EV", "Battery"]),
      configJson: JSON.stringify({
        listUrls: ["https://theicct.org/publications/"],
        articleLinkSelector: "a[href*='/publication/']",
        sameDomainOnly: true,
        linkLimit: 25,
      }),
      authJson: null,
    },
    {
      sourceType: SourceType.scrape,
      name: "ChargedEVs Newswire (Scrape)",
      enabled: true,
      priority: 55,
      pollingMinutes: 360,
      tagsJson: JSON.stringify(["EV", "Battery"]),
      configJson: JSON.stringify({
        listUrls: ["https://chargedevs.com/newswire/"],
        articleLinkSelector: "a[href*='/newswire/']",
        sameDomainOnly: true,
        linkLimit: 30,
        denyPatterns: ["#", "/category/", "/tag/", "/page/"],
      }),
      authJson: null,
    },
    {
      sourceType: SourceType.scrape,
      name: "electrive.com (Scrape)",
      enabled: true,
      priority: 60,
      pollingMinutes: 240,
      tagsJson: JSON.stringify(["EV", "Battery", "SDV"]),
      configJson: JSON.stringify({
        listUrls: ["https://www.electrive.com/"],
        articleLinkSelector: "a[href*='/202']",
        sameDomainOnly: true,
        allowPatterns: ["electrive.com/202"],
        denyPatterns: ["/wp-content/", "/wp-json/"],
        linkLimit: 40,
      }),
      authJson: null,
    },
    {
      sourceType: SourceType.scrape,
      name: "GreenCarReports (Scrape)",
      enabled: true,
      priority: 65,
      pollingMinutes: 360,
      tagsJson: JSON.stringify(["EV", "Battery"]),
      configJson: JSON.stringify({
        listUrls: ["https://www.greencarreports.com/news"],
        articleLinkSelector: "a.title[href^='/news/']",
        sameDomainOnly: true,
        denyPatterns: ["/gallery/", "/image/", "/photos/"],
        linkLimit: 40,
      }),
      authJson: null,
    },
    {
      sourceType: SourceType.scrape,
      name: "Autohome China News (Scrape)",
      enabled: true,
      priority: 62,
      pollingMinutes: 240,
      tagsJson: JSON.stringify(["EV", "Battery", "SDV", "AV", "CN"]),
      configJson: JSON.stringify({
        // Monthly archive page pattern requested by user.
        listUrls: ["https://www.autohome.com.cn/news/202602/"],
        articleLinkSelector: "a[href*='/news/202'][href*='.html']",
        articleLinkSelectors: [
          "a[href*='/news/202'][href*='.html']",
          "a[href*='autohome.com.cn/news/202'][href*='.html']",
        ],
        sameDomainOnly: true,
        allowPatterns: ["autohome.com.cn/news/202", ".html"],
        denyPatterns: ["#pvareaid", "/dealer/", "/price/", "/spec/", "/video/", "/pic/"],
        linkLimit: 60,
        resolveArticleDates: true,
        requirePublishedAt: true,
        articleDateConcurrency: 3,
      }),
      authJson: null,
    },
    {
      sourceType: SourceType.rss,
      name: "CarbonCredits RSS",
      enabled: true,
      priority: 70,
      pollingMinutes: 360,
      tagsJson: JSON.stringify(["EV", "Battery"]),
      configJson: JSON.stringify({ url: "https://carboncredits.com/rss" }),
      authJson: null,
    },
    {
      sourceType: SourceType.scrape,
      name: "TU Berlin News (Scrape)",
      enabled: true,
      priority: 80,
      pollingMinutes: 1440,
      tagsJson: JSON.stringify(["EV", "Battery"]),
      configJson: JSON.stringify({
        listUrls: ["https://www.tu.berlin/en/news"],
        articleLinkSelector: "a[href*='/en/news/detail/']",
        sameDomainOnly: true,
        linkLimit: 40,
      }),
      authJson: null,
    },
    {
      sourceType: SourceType.scrape,
      name: "IRU Newsroom (Scrape)",
      enabled: true,
      priority: 90,
      pollingMinutes: 1440,
      tagsJson: JSON.stringify(["EV", "Battery", "Policy"]),
      configJson: JSON.stringify({
        listUrls: ["https://www.iru.org/news-resources/newsroom"],
        articleLinkSelector: "a[href*='/news-resources/newsroom/']",
        sameDomainOnly: true,
        linkLimit: 40,
      }),
      authJson: null,
    },
    {
      sourceType: SourceType.scrape,
      name: "TruckingInfo News (Scrape)",
      enabled: false,
      priority: 95,
      pollingMinutes: 720,
      tagsJson: JSON.stringify(["EV", "Battery"]),
      configJson: JSON.stringify({
        listUrls: ["https://www.truckinginfo.com/news"],
        articleLinkSelector: "a[href*='/news/']",
        allowPatterns: ["truckinginfo.com/news/"],
        sameDomainOnly: true,
        jsRender: true,
        linkLimit: 30,
      }),
      authJson: null,
    },
    {
      sourceType: SourceType.scrape,
      name: "Batteries News",
      enabled: false,
      priority: 120,
      pollingMinutes: 360,
      tagsJson: JSON.stringify(["Battery"]),
      configJson: JSON.stringify({
        listUrls: ["https://www.batteriesnews.com/"],
        articleLinkSelector: "a[href*='/news/']",
      }),
      authJson: null,
    },
    {
      sourceType: SourceType.grok,
      name: "Grok EV Search",
      enabled: false,
      priority: 200,
      pollingMinutes: 240,
      tagsJson: JSON.stringify(["AV", "Vehicle Software", "BMS", "Battery", "SDV", "EV"]),
      configJson: JSON.stringify({
        query: "electric vehicle OR software-defined vehicle OR battery manufacturing",
        limit: 10,
      }),
      authJson: null,
    },
  ];

  for (const source of defaults) {
    await prisma.source.upsert({
      where: { name: source.name },
      update: source,
      create: source,
    });
  }

  // eslint-disable-next-line no-console
  console.log("Seed complete");
}

main()
  .catch((error) => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
