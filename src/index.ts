#!/usr/bin/env node
/**
 * MCP Server for Chick-fil-A
 * Provides tools for menu search, nutrition, locations, cart, orders, and rewards
 * via Playwright browser automation.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { chromium, Browser, BrowserContext, Page } from "playwright";

// ---------------------------------------------------------------------------
// Browser singleton
// ---------------------------------------------------------------------------

let browser: Browser | null = null;
let context: BrowserContext | null = null;

async function getBrowser(): Promise<Browser> {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  }
  return browser;
}

async function getContext(): Promise<BrowserContext> {
  if (!context) {
    const b = await getBrowser();
    context = await b.newContext({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      viewport: { width: 1280, height: 800 },
    });
  }
  return context;
}

async function newPage(): Promise<Page> {
  const ctx = await getContext();
  return ctx.newPage();
}

async function closeBrowser(): Promise<void> {
  if (context) {
    await context.close();
    context = null;
  }
  if (browser) {
    await browser.close();
    browser = null;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BASE_URL = "https://www.chick-fil-a.com";
const MENU_URL = `${BASE_URL}/menu`;
const LOCATIONS_URL = `${BASE_URL}/locations`;

function truncate(text: string, max = 500): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function safeText(s: string | null | undefined): string {
  return (s ?? "").trim();
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

async function searchMenu(query: string, category?: string): Promise<string> {
  const page = await newPage();
  try {
    await page.goto(MENU_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    // Try to find menu items by scraping the page text
    const items = await page.evaluate((q: string) => {
      const results: Array<{ name: string; description: string; price: string }> = [];
      // Look for common menu item containers
      const selectors = [
        '[class*="menu-item"]',
        '[class*="MenuItem"]',
        '[data-testid*="menu"]',
        'article',
        '[class*="product"]',
      ];

      for (const sel of selectors) {
        const nodes = document.querySelectorAll(sel);
        if (nodes.length > 0) {
          nodes.forEach((node) => {
            const name = (node.querySelector('h2,h3,h4,[class*="name"],[class*="title"]') as HTMLElement)?.innerText ?? '';
            const desc = (node.querySelector('p,[class*="desc"]') as HTMLElement)?.innerText ?? '';
            const price = (node.querySelector('[class*="price"],[class*="Price"]') as HTMLElement)?.innerText ?? '';
            if (name && name.toLowerCase().includes(q.toLowerCase())) {
              results.push({ name: name.trim(), description: desc.trim(), price: price.trim() });
            }
          });
          if (results.length > 0) break;
        }
      }

      // Fallback: search all text on page
      if (results.length === 0) {
        const allText = document.body.innerText;
        const lines = allText.split('\n').map((l: string) => l.trim()).filter((l: string) => l.length > 0);
        const matching = lines.filter((l: string) => l.toLowerCase().includes(q.toLowerCase()));
        matching.slice(0, 10).forEach((l: string) => results.push({ name: l, description: '', price: '' }));
      }

      return results;
    }, query);

    if (items.length === 0) {
      // Return page title + a note
      const title = await page.title();
      return JSON.stringify({
        query,
        results: [],
        note: `No items found matching "${query}". Page loaded: ${title}. Try broader search terms like "sandwich", "salad", "nuggets".`,
      }, null, 2);
    }

    const filtered = category
      ? items.filter((i) => i.name.toLowerCase().includes(category.toLowerCase()))
      : items;

    return JSON.stringify({ query, category, results: filtered.slice(0, 20) }, null, 2);
  } finally {
    await page.close();
  }
}

async function getNutrition(itemName: string): Promise<string> {
  const page = await newPage();
  try {
    // Navigate to the nutrition calculator / menu details page
    const searchUrl = `${MENU_URL}/${encodeURIComponent(itemName.toLowerCase().replace(/\s+/g, '-'))}`;
    await page.goto(MENU_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    const nutrition = await page.evaluate((item: string) => {
      const result: Record<string, string> = {};

      // Search for nutrition facts tables
      const tables = document.querySelectorAll('table,[class*="nutrition"],[class*="Nutrition"]');
      tables.forEach((table) => {
        const text = (table as HTMLElement).innerText;
        if (text.toLowerCase().includes('calorie') || text.toLowerCase().includes('fat')) {
          const rows = table.querySelectorAll('tr,[class*="row"]');
          rows.forEach((row) => {
            const cells = row.querySelectorAll('td,th,[class*="cell"]');
            if (cells.length >= 2) {
              const label = safeInnerText(cells[0]);
              const value = safeInnerText(cells[1]);
              if (label && value) result[label] = value;
            }
          });
        }
      });

      // Also look for dl/dt/dd patterns
      const dts = document.querySelectorAll('dt');
      dts.forEach((dt) => {
        const dd = dt.nextElementSibling;
        if (dd && dd.tagName === 'DD') {
          result[(dt as HTMLElement).innerText.trim()] = (dd as HTMLElement).innerText.trim();
        }
      });

      return result;

      function safeInnerText(el: Element): string {
        return ((el as HTMLElement).innerText ?? '').trim();
      }
    });

    if (Object.keys(nutrition).length === 0) {
      return JSON.stringify({
        item: itemName,
        note: "Nutrition details not found on current page. For accurate nutrition info, visit https://www.chick-fil-a.com/nutrition-calculator",
        tip: "Use the Chick-fil-A nutrition calculator for detailed per-item nutrition facts.",
      }, null, 2);
    }

    return JSON.stringify({ item: itemName, nutrition }, null, 2);
  } finally {
    await page.close();
  }
}

async function findLocations(zipOrCity: string, radius?: number): Promise<string> {
  const page = await newPage();
  try {
    await page.goto(LOCATIONS_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    // Try to enter the search query in the locations search box
    const searchInput = await page.$('input[type="search"],input[placeholder*="location"],input[placeholder*="zip"],input[placeholder*="city"],input[name*="search"]');
    if (searchInput) {
      await searchInput.fill(zipOrCity);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(3000);
    }

    const locations = await page.evaluate(() => {
      const results: Array<{ name: string; address: string; phone: string; hours: string }> = [];

      const selectors = [
        '[class*="location-card"]',
        '[class*="LocationCard"]',
        '[class*="restaurant"]',
        '[data-testid*="location"]',
        'article',
      ];

      for (const sel of selectors) {
        const nodes = document.querySelectorAll(sel);
        if (nodes.length > 0) {
          nodes.forEach((node) => {
            const name = ((node.querySelector('h2,h3,[class*="name"]') as HTMLElement)?.innerText ?? '').trim();
            const address = ((node.querySelector('[class*="address"],address') as HTMLElement)?.innerText ?? '').trim();
            const phone = ((node.querySelector('[class*="phone"],a[href^="tel"]') as HTMLElement)?.innerText ?? '').trim();
            const hours = ((node.querySelector('[class*="hour"]') as HTMLElement)?.innerText ?? '').trim();
            if (name || address) {
              results.push({ name, address, phone, hours: hours.slice(0, 200) });
            }
          });
          if (results.length > 0) break;
        }
      }
      return results;
    });

    if (locations.length === 0) {
      return JSON.stringify({
        search: zipOrCity,
        radius: radius ?? 25,
        results: [],
        note: `No locations found for "${zipOrCity}". Visit ${LOCATIONS_URL} to find restaurants near you.`,
      }, null, 2);
    }

    return JSON.stringify({
      search: zipOrCity,
      radius: radius ?? 25,
      count: locations.length,
      locations: locations.slice(0, 10),
    }, null, 2);
  } finally {
    await page.close();
  }
}

async function addToCart(
  itemName: string,
  quantity: number,
  customizations?: string,
): Promise<string> {
  const page = await newPage();
  try {
    await page.goto(MENU_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    // Try to find the item and click it
    const itemLink = await page.$(`a:has-text("${itemName}"), button:has-text("${itemName}")`);
    if (!itemLink) {
      return JSON.stringify({
        success: false,
        item: itemName,
        quantity,
        message: `Could not find "${itemName}" on the menu. You may need to be logged in to add items to cart. Visit ${MENU_URL} to browse and add items.`,
      }, null, 2);
    }

    await itemLink.click();
    await page.waitForTimeout(2000);

    // Try to find quantity input and add-to-cart button
    const qtyInput = await page.$('input[type="number"],[class*="quantity"]');
    if (qtyInput) {
      await qtyInput.fill(String(quantity));
    }

    const addBtn = await page.$('button:has-text("Add to"),button:has-text("add to cart"),button:has-text("Add to Order")');
    if (addBtn) {
      await addBtn.click();
      await page.waitForTimeout(1500);
      return JSON.stringify({
        success: true,
        item: itemName,
        quantity,
        customizations: customizations ?? null,
        message: `Added ${quantity}x ${itemName} to cart.`,
      }, null, 2);
    }

    return JSON.stringify({
      success: false,
      item: itemName,
      quantity,
      message: "Found item page but could not locate 'Add to Cart' button. Login may be required.",
    }, null, 2);
  } finally {
    await page.close();
  }
}

async function placeOrder(
  locationId: string,
  paymentMethod: string,
  specialInstructions?: string,
  confirm: boolean = false,
): Promise<string> {
  // CONFIRM GATE: placing an order is a paid action. Without confirm===true we
  // return a preview and do NOT launch a browser or place anything.
  if (confirm !== true) {
    return JSON.stringify({
      success: false,
      preview: true,
      action: "place_order",
      locationId,
      paymentMethod,
      specialInstructions: specialInstructions ?? null,
      message:
        "PREVIEW ONLY — no order was placed. This is a PAID action. Re-call place_order with confirm=true to attempt the order.",
    }, null, 2);
  }
  // Note: placing real orders requires full authentication and payment info.
  // This implementation navigates to the order flow and reports status.
  const page = await newPage();
  try {
    await page.goto(`${BASE_URL}/order`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    const pageText = await page.evaluate(() => document.body.innerText.slice(0, 1000));
    const isLoggedIn = pageText.toLowerCase().includes("sign out") || pageText.toLowerCase().includes("my account");

    if (!isLoggedIn) {
      return JSON.stringify({
        success: false,
        locationId,
        paymentMethod,
        message: "Authentication required. Please log in to your Chick-fil-A One account before placing orders.",
        loginUrl: `${BASE_URL}/one/login`,
        note: "Mobile orders require an active Chick-fil-A One account with saved payment method.",
      }, null, 2);
    }

    return JSON.stringify({
      success: false,
      locationId,
      paymentMethod,
      specialInstructions: specialInstructions ?? null,
      message: "Order placement requires interactive authentication and payment confirmation. Navigate to the Chick-fil-A app or website to complete checkout.",
      orderUrl: `${BASE_URL}/order`,
    }, null, 2);
  } finally {
    await page.close();
  }
}

async function checkOrderStatus(orderId?: string): Promise<string> {
  const page = await newPage();
  try {
    const url = orderId
      ? `${BASE_URL}/order/status/${orderId}`
      : `${BASE_URL}/order/history`;

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    const pageText = await page.evaluate(() => document.body.innerText.slice(0, 2000));
    const isLoggedIn = pageText.toLowerCase().includes("sign out") || pageText.toLowerCase().includes("my account");

    if (!isLoggedIn) {
      return JSON.stringify({
        orderId: orderId ?? null,
        authenticated: false,
        message: "Login required to view order status. Please authenticate with your Chick-fil-A One account.",
        loginUrl: `${BASE_URL}/one/login`,
      }, null, 2);
    }

    // Try to extract order info from page
    const orderInfo = await page.evaluate(() => {
      const statusEl = document.querySelector('[class*="status"],[class*="order-status"],[data-testid*="status"]') as HTMLElement;
      const orderNumEl = document.querySelector('[class*="order-number"],[class*="orderNumber"]') as HTMLElement;
      const timeEl = document.querySelector('[class*="time"],[class*="eta"]') as HTMLElement;

      return {
        status: statusEl?.innerText.trim() ?? null,
        orderNumber: orderNumEl?.innerText.trim() ?? null,
        eta: timeEl?.innerText.trim() ?? null,
        rawText: document.body.innerText.slice(0, 500),
      };
    });

    return JSON.stringify({
      orderId: orderId ?? null,
      authenticated: true,
      ...orderInfo,
    }, null, 2);
  } finally {
    await page.close();
  }
}

async function viewRewards(): Promise<string> {
  const page = await newPage();
  try {
    await page.goto(`${BASE_URL}/one`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    const rewards = await page.evaluate(() => {
      const pointsEl = document.querySelector('[class*="points"],[class*="Points"],[data-testid*="points"]') as HTMLElement;
      const tierEl = document.querySelector('[class*="tier"],[class*="Tier"],[class*="status"]') as HTMLElement;
      const rewardsList = Array.from(document.querySelectorAll('[class*="reward-item"],[class*="RewardItem"],[class*="offer"]'))
        .map((el) => (el as HTMLElement).innerText.trim())
        .filter((t) => t.length > 0)
        .slice(0, 10);

      return {
        points: pointsEl?.innerText.trim() ?? null,
        tier: tierEl?.innerText.trim() ?? null,
        availableRewards: rewardsList,
        rawText: document.body.innerText.slice(0, 600),
      };
    });

    const isLoggedIn = (rewards.rawText ?? "").toLowerCase().includes("sign out");

    if (!isLoggedIn) {
      return JSON.stringify({
        authenticated: false,
        message: "Login required to view Chick-fil-A One rewards and points.",
        loginUrl: `${BASE_URL}/one/login`,
        programInfo: "Chick-fil-A One members earn points on every purchase and can redeem rewards.",
      }, null, 2);
    }

    return JSON.stringify({
      authenticated: true,
      points: rewards.points,
      membershipTier: rewards.tier,
      availableRewards: rewards.availableRewards,
    }, null, 2);
  } finally {
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new Server(
  {
    name: "mcp-chickfila",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

// List tools
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "search_menu",
      description:
        "Search Chick-fil-A menu items by name or keyword. Returns matching items with descriptions and prices.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: 'Search term, e.g. "spicy chicken sandwich", "nuggets", "salad"',
          },
          category: {
            type: "string",
            description: 'Optional category filter, e.g. "entrees", "sides", "beverages", "desserts"',
          },
        },
        required: ["query"],
      },
    },
    {
      name: "get_nutrition",
      description:
        "Get detailed nutrition information for a specific Chick-fil-A menu item.",
      inputSchema: {
        type: "object",
        properties: {
          item_name: {
            type: "string",
            description: 'Name of the menu item, e.g. "Spicy Deluxe Sandwich", "Waffle Potato Fries"',
          },
        },
        required: ["item_name"],
      },
    },
    {
      name: "find_locations",
      description:
        "Find nearby Chick-fil-A locations by ZIP code or city name.",
      inputSchema: {
        type: "object",
        properties: {
          zip_or_city: {
            type: "string",
            description: 'ZIP code or city name, e.g. "30301" or "Atlanta, GA"',
          },
          radius_miles: {
            type: "number",
            description: "Search radius in miles (default: 25)",
          },
        },
        required: ["zip_or_city"],
      },
    },
    {
      name: "add_to_cart",
      description:
        "Add a menu item to the Chick-fil-A mobile order cart. Requires being logged in to Chick-fil-A One.",
      inputSchema: {
        type: "object",
        properties: {
          item_name: {
            type: "string",
            description: "Name of the menu item to add",
          },
          quantity: {
            type: "number",
            description: "Number of items to add (default: 1)",
          },
          customizations: {
            type: "string",
            description: 'Optional customizations, e.g. "no pickles, extra sauce"',
          },
        },
        required: ["item_name"],
      },
    },
    {
      name: "place_order",
      description:
        "Place a mobile order at a Chick-fil-A location (PAID action). Requires confirm=true to execute; otherwise returns a preview without ordering.",
      inputSchema: {
        type: "object",
        properties: {
          location_id: {
            type: "string",
            description: "Chick-fil-A restaurant location ID",
          },
          payment_method: {
            type: "string",
            description: 'Payment method to use, e.g. "saved card", "Chick-fil-A One points"',
          },
          special_instructions: {
            type: "string",
            description: "Optional special instructions for the order",
          },
          confirm: {
            type: "boolean",
            description: "Must be true to actually place the order. Defaults to false (preview only).",
          },
        },
        required: ["location_id", "payment_method"],
      },
    },
    {
      name: "check_order_status",
      description:
        "Check the status of a Chick-fil-A mobile order. Requires authentication.",
      inputSchema: {
        type: "object",
        properties: {
          order_id: {
            type: "string",
            description: "Order ID to check (optional — omit to see recent order history)",
          },
        },
        required: [],
      },
    },
    {
      name: "view_rewards",
      description:
        "View Chick-fil-A One rewards, points balance, membership tier, and available offers. Requires authentication.",
      inputSchema: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  ],
}));

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    let result: string;

    switch (name) {
      case "search_menu":
        result = await searchMenu(
          String((args as any).query),
          (args as any).category ? String((args as any).category) : undefined,
        );
        break;

      case "get_nutrition":
        result = await getNutrition(String((args as any).item_name));
        break;

      case "find_locations":
        result = await findLocations(
          String((args as any).zip_or_city),
          (args as any).radius_miles ? Number((args as any).radius_miles) : undefined,
        );
        break;

      case "add_to_cart":
        result = await addToCart(
          String((args as any).item_name),
          (args as any).quantity ? Number((args as any).quantity) : 1,
          (args as any).customizations ? String((args as any).customizations) : undefined,
        );
        break;

      case "place_order":
        result = await placeOrder(
          String((args as any).location_id),
          String((args as any).payment_method),
          (args as any).special_instructions
            ? String((args as any).special_instructions)
            : undefined,
          (args as any).confirm === true,
        );
        break;

      case "check_order_status":
        result = await checkOrderStatus(
          (args as any).order_id ? String((args as any).order_id) : undefined,
        );
        break;

      case "view_rewards":
        result = await viewRewards();
        break;

      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }

    return {
      content: [{ type: "text", text: result }],
    };
  } catch (err) {
    if (err instanceof McpError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new McpError(ErrorCode.InternalError, `Tool "${name}" failed: ${message}`);
  }
});

// Startup
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Clean up browser on exit
  process.on("exit", () => { closeBrowser().catch(() => {}); });
  process.on("SIGINT", async () => { await closeBrowser(); process.exit(0); });
  process.on("SIGTERM", async () => { await closeBrowser(); process.exit(0); });
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
