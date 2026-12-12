/**
 * PROTOTYPE, throwaway (#1529). The invented world of the Goals prototype:
 * Northwind Market's Storefront, the goal Rogier sets, what Hercule finds for
 * it in Linear and GitHub, the plan it drafts, and the story of events that
 * delivers it. Every name, ticket, PR and number here is made up.
 */
import type { Look } from "../../faces/look";

// ---------- Colleagues ----------

export interface Colleague {
  readonly name: string;
  readonly look: Look;
}

const colleague = (name: string, look: Look): Colleague => ({ name, look });

export const AGENTS = {
  ledger: colleague("Claude · stripe upgrade", {
    hue: "lime",
    shape: "egg",
    accessories: ["glasses"],
    headwear: null,
  }),
  domain: colleague("Codex · merchant domain", {
    hue: "sky",
    shape: "tall",
    accessories: [],
    headwear: "beret",
  }),
  button: colleague("Claude · wallet button", {
    hue: "orchid",
    shape: "round",
    accessories: ["bowtie"],
    headwear: null,
  }),
  hooks: colleague("Claude · order webhook", {
    hue: "teal",
    shape: "wide",
    accessories: ["watch"],
    headwear: null,
  }),
  receipts: colleague("Codex · receipts", {
    hue: "peach",
    shape: "egg",
    accessories: [],
    headwear: "cloche",
  }),
  proof: colleague("Claude · proof", {
    hue: "iris",
    shape: "round",
    accessories: ["monocle"],
    headwear: null,
  }),
  refunds: colleague("Claude · refunds-service", {
    hue: "mint",
    shape: "tall",
    accessories: ["glasses"],
    headwear: null,
  }),
  rollout: colleague("Codex · rollout", {
    hue: "grape",
    shape: "wide",
    accessories: [],
    headwear: "headset",
  }),
} as const;

export type AgentId = keyof typeof AGENTS;

// ---------- The goal ----------

export const GOAL_TEXT =
  "Shoppers can pay with Apple Pay and Google Pay at checkout, live before the holiday sale on Jan 15";

export const GOAL = {
  title: "Shoppers can pay with Apple Pay and Google Pay at checkout",
  due: "Fri Jan 15",
  dueNote: "the holiday sale",
  project: "Storefront",
  setAt: "Mon Dec 14, 09:12",
};

/** What Hercule must ask Rogier about before it acts. The decision of the story comes from the first. */
export const GUARDRAILS: readonly string[] = [
  "changes a service or work someone else owns",
  "would miss Fri Jan 15",
  "merges a PR no person has reviewed",
  "spends more than $40 of model time",
];

// ---------- Discovery ----------

export type SourceKind = "linear" | "github";

export type Verdict = "task" | "merged" | "branch" | "left-out";

export interface Source {
  readonly id: string;
  readonly kind: SourceKind;
  readonly ref: string;
  readonly title: string;
  /** Where it stands in its own tool. */
  readonly status: string;
  /** How Hercule found it: the provenance line. */
  readonly found: string;
  readonly verdict: Verdict;
  /** What Hercule did with it, in words. */
  readonly verdictText: string;
  /** The source this one duplicates, for `merged`. */
  readonly dupOf?: string;
}

export const SEARCHED =
  "Searched Linear and GitHub (northwind/shop, refunds-service) for checkout, wallet, Apple Pay and Google Pay";

/** What discovery promises about work it finds that someone else owns. */
export const READ_ONLY =
  "Hercule only reads what it finds. It changes nothing someone else owns unless you allow it.";

export const SOURCES: readonly Source[] = [
  {
    id: "nw-412",
    kind: "linear",
    ref: "NW-412",
    title: "Apple Pay at checkout",
    status: "Backlog · no owner",
    found: "Title matches “Apple Pay”",
    verdict: "task",
    verdictText: "In the wallet button task. Nobody owns it, so Hercule takes it",
  },
  {
    id: "nw-588",
    kind: "linear",
    ref: "NW-588",
    title: "Add a Google Pay button to the basket",
    status: "Todo · no owner",
    found: "Title matches “Google Pay”",
    verdict: "task",
    verdictText: "Its own ask, in the same task: one Stripe button shows both wallets",
  },
  {
    id: "nw-519",
    kind: "linear",
    ref: "NW-519",
    title: "Customers keep asking for Apple Pay",
    status: "Triage · Sam Reyes, Support",
    found: "Asks for what NW-412 describes",
    verdict: "merged",
    verdictText: "Same ask as NW-412, counted once. Sam owns it, so it stays open",
    dupOf: "nw-412",
  },
  {
    id: "pr-2231",
    kind: "github",
    ref: "#2231",
    title: "wip: payment request button",
    status: "Draft by Mara Okafor · quiet for 41 days",
    found: "Touches PaymentButtons.tsx and links NW-412",
    verdict: "branch",
    verdictText: "Builds on Mara’s commits in a new branch. Her draft stays untouched",
  },
  {
    id: "nw-603",
    kind: "linear",
    ref: "NW-603",
    title: "Upgrade stripe-node to v18",
    status: "Backlog · no owner",
    found: "The order webhook needs v18’s wallet fields",
    verdict: "task",
    verdictText: "Became the Stripe upgrade task. Nobody owns it, so Hercule takes it",
  },
  {
    id: "nw-377",
    kind: "linear",
    ref: "NW-377",
    title: "PayPal Express checkout",
    status: "Backlog",
    found: "Mentions “express checkout”",
    verdict: "left-out",
    verdictText: "Left out: another payment method, not this goal",
  },
  {
    id: "gh-2190",
    kind: "github",
    ref: "#2190",
    title: "Safari: Pay button 2px off on iOS 18",
    status: "Open issue",
    found: "Mentions the checkout pay button",
    verdict: "left-out",
    verdictText: "Left out: the old card button, fixed separately",
  },
];

// ---------- The plan ----------

export interface Link {
  readonly kind: SourceKind;
  readonly ref: string;
}

export interface PlanTask {
  readonly id: string;
  readonly title: string;
  /** Why the task is in the plan, one line. */
  readonly why: string;
  readonly deps: readonly string[];
  readonly agent: AgentId;
  readonly links: readonly Link[];
  /** Added by Rogier while he edited the plan. */
  readonly byYou?: boolean;
}

export const DRAFT_PLAN: readonly PlanTask[] = [
  {
    id: "t1",
    title: "Upgrade stripe-node to v18",
    why: "The order webhook needs the wallet fields of Stripe API 2026-03",
    deps: [],
    agent: "ledger",
    links: [{ kind: "linear", ref: "NW-603" }],
  },
  {
    id: "t2",
    title: "Verify the Apple Pay merchant domain",
    why: "Apple shows the button only on a verified domain",
    deps: [],
    agent: "domain",
    links: [],
  },
  {
    id: "t3",
    title: "Wallet button at checkout",
    why: "One Stripe button for Apple Pay and Google Pay, built on Mara’s draft",
    deps: [],
    agent: "button",
    links: [
      { kind: "linear", ref: "NW-412" },
      { kind: "linear", ref: "NW-588" },
      { kind: "github", ref: "#2231" },
    ],
  },
  {
    id: "t4",
    title: "Handle wallet payments in the order webhook",
    why: "An order must be created when a wallet payment succeeds",
    deps: ["t1"],
    agent: "hooks",
    links: [],
  },
  {
    id: "t5",
    title: "Show the wallet on receipts and the confirmation email",
    why: "“Apple Pay ·· 4242”, not a blank card line",
    deps: [],
    agent: "receipts",
    links: [],
  },
  {
    id: "t6",
    title: "Prove it on real devices",
    why: "Test-mode payments on iPhone Safari and Pixel Chrome, recorded",
    deps: ["t2", "t3", "t4", "t5"],
    agent: "proof",
    links: [],
  },
  {
    id: "t7",
    title: "Roll out behind wallet_pay",
    why: "10% of shoppers for a day, then everyone if errors stay under 0.5%",
    deps: ["t6"],
    agent: "rollout",
    links: [],
  },
];

/** The task the decision adds when Rogier allows the one refunds-service PR. */
export const REFUNDS_TASK: PlanTask = {
  id: "t8",
  title: "One PR to refunds-service: read v18 refund events",
  why: "Allowed by you: the charge.refunded parser only. The Ledger team reviews and merges it",
  deps: ["t1"],
  agent: "refunds",
  links: [],
};

// ---------- The decision ----------

export type Choice = "upgrade" | "pin";

export const DECISION = {
  question: "Allow one PR to the Ledger team’s refunds-service?",
  context:
    "stripe-node v18 changes the charge.refunded event: refunds is now a list object. refunds-service reads that event, and its contract test fails on the upgrade PR #2241.",
  why: "Asked because of your rule: ask before changing a service someone else owns.",
  ifWait:
    "If you wait: #2241 stays a draft and nothing in refunds-service changes. The Jan 8 forecast holds until Wed; each day after moves it a day. Hercule won’t pick for you.",
  options: [
    {
      id: "upgrade" as const,
      label: "Allow one PR to refunds-service",
      detail:
        "Only the charge.refunded parser, about 3 hours. The Ledger team reviews and merges it; Hercule can’t merge there and touches nothing else in it.",
      cost: "Forecast moves 1 day, to Jan 9",
      button: "Allow this one PR",
      recommended: true,
    },
    {
      id: "pin" as const,
      label: "Leave refunds-service untouched",
      detail:
        "Its Stripe webhook keeps API 2024-06, as today, while the shop moves to v18. Two API versions until the Ledger team upgrades; Stripe retires 2024-06 in Sep 2027.",
      cost: "Forecast stays Jan 8",
      button: "Leave it untouched",
      recommended: false,
    },
  ],
};

// ---------- The story ----------

export type TaskStatus = "queued" | "working" | "review" | "retrying" | "needs-you" | "done";

export type EntryKind =
  | "start"
  | "pr"
  | "ci-pass"
  | "ci-fail"
  | "retry"
  | "review"
  | "addressed"
  | "merged"
  | "decision"
  | "proof"
  | "flag";

export interface Entry {
  readonly at: string;
  readonly kind: EntryKind;
  readonly text: string;
  /** A quote, a log line or a command, set apart under the text. */
  readonly detail?: string;
}

export interface Pr {
  readonly ref: string;
  readonly title: string;
  readonly state: "open" | "merged";
  readonly checks?: string;
}

export interface Proof {
  readonly label: string;
  readonly detail: string;
}

export interface Step {
  readonly task: string;
  readonly status?: TaskStatus;
  /** What the task is doing now, and why. */
  readonly now?: string;
  readonly entry?: Entry;
  readonly pr?: Pr;
  readonly proof?: readonly Proof[];
}

export interface StoryEvent {
  readonly at: string;
  /** The goal's status sentence once this event has happened. */
  readonly headline: string;
  readonly steps: readonly Step[];
  /** Only on this branch of the decision. */
  readonly when?: Choice;
  /** The decision is asked here; the story stops until Rogier answers. */
  readonly asks?: boolean;
  readonly forecast?: string;
  /** The story step that opens right after this event. */
  readonly mark?: "moving" | "resumed";
}

const OPEN_2240: Pr = {
  ref: "#2240",
  title: "Serve the Apple Pay domain association file",
  state: "open",
  checks: "12 checks passed",
};

export const EVENTS: readonly StoryEvent[] = [
  {
    at: "Mon 09:14",
    headline:
      "Four agents started: the Stripe upgrade, the Apple Pay domain, the wallet button and receipts.",
    forecast: "Jan 8",
    steps: [
      {
        task: "t1",
        status: "working",
        now: "Reading the stripe-node changelog from v15 to v18",
        entry: { at: "Mon 09:14", kind: "start", text: "Started on a fresh branch from main" },
      },
      {
        task: "t2",
        status: "working",
        now: "Adding Apple’s domain association file to the shop",
        entry: { at: "Mon 09:14", kind: "start", text: "Started on a fresh branch from main" },
      },
      {
        task: "t3",
        status: "working",
        now: "Building on Mara’s commits from #2231 in a new branch",
        entry: {
          at: "Mon 09:14",
          kind: "start",
          text: "New branch from Mara’s commits, rebased on main. Her draft #2231 is untouched",
        },
      },
      {
        task: "t5",
        status: "working",
        now: "Writing the wallet line for receipts",
        entry: { at: "Mon 09:14", kind: "start", text: "Started on a fresh branch from main" },
      },
    ],
  },
  {
    at: "Mon 09:51",
    headline: "Domain and receipts PRs are in review. The upgrade is changing 23 call sites.",
    steps: [
      {
        task: "t2",
        status: "review",
        now: "Waiting for Mara’s review",
        pr: OPEN_2240,
        entry: {
          at: "Mon 09:51",
          kind: "pr",
          text: "Opened #2240 and asked Mara Okafor to review",
        },
      },
      {
        task: "t5",
        status: "review",
        now: "Waiting for Jonas’s review",
        pr: {
          ref: "#2244",
          title: "Show the wallet on receipts",
          state: "open",
          checks: "29 checks passed",
        },
        entry: { at: "Mon 09:48", kind: "pr", text: "Opened #2244 and asked Jonas Lind to review" },
      },
      { task: "t1", now: "Changing 23 call sites to the v18 types" },
    ],
  },
  {
    at: "Mon 10:40",
    headline: "Apple Pay domain is verified. The upgrade and the wallet button are in checks.",
    steps: [
      {
        task: "t2",
        status: "done",
        now: "Merged · domain verified",
        pr: { ...OPEN_2240, state: "merged" },
        entry: {
          at: "Mon 10:31",
          kind: "review",
          text: "Mara approved",
          detail: "Looks good, ship it.",
        },
        proof: [
          {
            label: "Domain verified",
            detail:
              "GET /.well-known/apple-developer-merchantid-domain-association → 200, Stripe shows Verified",
          },
        ],
      },
      { task: "t2", entry: { at: "Mon 10:33", kind: "merged", text: "Merged #2240" } },
      {
        task: "t2",
        entry: {
          at: "Mon 10:40",
          kind: "proof",
          text: "Proof: Stripe lists shop.northwind.example as verified",
        },
      },
      {
        task: "t1",
        now: "Running checks on #2241",
        pr: {
          ref: "#2241",
          title: "Upgrade stripe-node to 18.2",
          state: "open",
          checks: "Checks running",
        },
        entry: { at: "Mon 10:22", kind: "pr", text: "Opened #2241, draft until checks pass" },
      },
      {
        task: "t3",
        now: "Running checks on #2243",
        pr: {
          ref: "#2243",
          title: "Wallet button at checkout",
          state: "open",
          checks: "Checks running",
        },
        entry: {
          at: "Mon 10:36",
          kind: "pr",
          text: "Opened #2243 with Mara as co-author, and asked her to review",
        },
      },
    ],
  },
  {
    at: "Mon 11:20",
    headline:
      "Receipts merged. A checkout test failed on the wallet button; Hercule found why and is retrying.",
    steps: [
      {
        task: "t5",
        status: "done",
        now: "Merged · Jonas approved",
        pr: {
          ref: "#2244",
          title: "Show the wallet on receipts",
          state: "merged",
          checks: "29 checks passed",
        },
        entry: { at: "Mon 11:02", kind: "merged", text: "Jonas approved, merged #2244" },
      },
      {
        task: "t3",
        status: "retrying",
        now: "Retrying: the button drew before canMakePayment() answered",
        pr: {
          ref: "#2243",
          title: "Wallet button at checkout",
          state: "open",
          checks: "1 of 34 checks failed",
        },
        entry: {
          at: "Mon 11:12",
          kind: "ci-fail",
          text: "Attempt 1 failed: e2e checkout-wallet.spec.ts",
          detail: "TimeoutError: waiting for frame[name=payment-sheet] · 30000ms exceeded",
        },
      },
      {
        task: "t3",
        entry: {
          at: "Mon 11:20",
          kind: "retry",
          text: "Cause: the button rendered before canMakePayment() resolved. Now waits for it.",
        },
      },
    ],
  },
  {
    at: "Mon 12:05",
    mark: "moving",
    headline:
      "Attempt 2 passed. Mara asked for one change on the wallet button, and Hercule is making it.",
    steps: [
      {
        task: "t3",
        entry: { at: "Mon 11:41", kind: "ci-pass", text: "Attempt 2 passed: 34 checks" },
      },
      {
        task: "t3",
        status: "review",
        now: "Making Mara’s change: hide the button when no wallet is available",
        pr: {
          ref: "#2243",
          title: "Wallet button at checkout",
          state: "open",
          checks: "34 checks passed",
        },
        entry: {
          at: "Mon 12:05",
          kind: "review",
          text: "Mara Okafor requested a change",
          detail: "Hide the button when canMakePayment() is false. Please don’t show it disabled.",
        },
      },
    ],
  },
  {
    at: "Mon 12:30",
    headline: "One decision needed: the Stripe upgrade reaches the Ledger team’s refunds-service.",
    asks: true,
    steps: [
      {
        task: "t1",
        status: "needs-you",
        now: "Holding #2241 as a draft for your answer on refunds-service",
        pr: {
          ref: "#2241",
          title: "Upgrade stripe-node to 18.2",
          state: "open",
          checks: "1 of 31 checks failed",
        },
        entry: {
          at: "Mon 12:30",
          kind: "ci-fail",
          text: "Contract test of refunds-service failed",
          detail:
            "refunds-service › charge.refunded › expected refunds to be an array, got { object: 'list', data: [...] }",
        },
      },
    ],
  },
  // ----- after the decision -----
  {
    at: "Mon 12:48",
    when: "upgrade",
    headline: "Back to work: one PR to refunds-service, as you allowed, beside the upgrade.",
    forecast: "Jan 9",
    steps: [
      {
        task: "t1",
        status: "working",
        now: "Finishing the upgrade; the refunds-service PR is its own task",
        entry: { at: "Mon 12:48", kind: "decision", text: "You allowed one PR to refunds-service" },
      },
      {
        task: "t8",
        status: "working",
        now: "Changing only the charge.refunded parser, as you allowed",
        entry: { at: "Mon 12:48", kind: "start", text: "Added to the plan by your decision" },
      },
    ],
  },
  {
    at: "Mon 12:48",
    when: "pin",
    headline: "Back to work: refunds-service stays untouched, on API 2024-06.",
    steps: [
      {
        task: "t1",
        status: "working",
        now: "Moving only the shop to v18; refunds-service keeps 2024-06",
        entry: {
          at: "Mon 12:48",
          kind: "decision",
          text: "You chose to leave refunds-service untouched",
        },
      },
    ],
  },
  {
    at: "Mon 13:10",
    mark: "resumed",
    headline: "Wallet button merged: Mara approved the change she asked for.",
    steps: [
      {
        task: "t3",
        entry: {
          at: "Mon 12:52",
          kind: "addressed",
          text: "Addressed in 3f2a1c9: the button is hidden when no wallet is available",
        },
      },
      {
        task: "t3",
        status: "done",
        now: "Merged · Mara approved",
        pr: {
          ref: "#2243",
          title: "Wallet button at checkout",
          state: "merged",
          checks: "34 checks passed",
        },
        entry: { at: "Mon 13:10", kind: "merged", text: "Mara approved 3f2a1c9, merged #2243" },
        proof: [
          {
            label: "Review addressed",
            detail: "Mara’s change request on #2243: hidden with no wallet, 3f2a1c9, she approved",
          },
          {
            label: "Retry explained",
            detail: "Attempt 1 timed out: drew before canMakePayment(). Attempt 2: 34 of 34 checks",
          },
        ],
      },
    ],
  },
  {
    at: "Mon 14:10",
    headline: "Stripe upgrade merged. The order webhook started.",
    steps: [
      {
        task: "t1",
        status: "done",
        now: "Merged · 31 checks passed",
        pr: {
          ref: "#2241",
          title: "Upgrade stripe-node to 18.2",
          state: "merged",
          checks: "31 checks passed",
        },
        entry: { at: "Mon 13:58", kind: "review", text: "Jonas Lind approved" },
      },
      { task: "t1", entry: { at: "Mon 14:10", kind: "merged", text: "Merged #2241" } },
      {
        task: "t4",
        status: "working",
        now: "Adding payment_intent.succeeded for wallet payments",
        entry: { at: "Mon 14:12", kind: "start", text: "Unblocked by the upgrade" },
      },
    ],
  },
  {
    at: "Mon 15:02",
    when: "upgrade",
    headline: "The refunds-service PR is with the Ledger team. The webhook is in progress.",
    steps: [
      {
        task: "t8",
        status: "review",
        now: "Waiting for Priya Shah (Ledger team), who merges it",
        pr: {
          ref: "refunds-service#418",
          title: "Read v18 charge.refunded events",
          state: "open",
          checks: "8 checks passed",
        },
        entry: {
          at: "Mon 15:02",
          kind: "pr",
          text: "Opened refunds-service#418 and asked the Ledger team to review and merge",
        },
      },
    ],
  },
  {
    at: "Mon 16:20",
    headline: "Order webhook merged after Jonas’s review.",
    steps: [
      {
        task: "t4",
        status: "done",
        now: "Merged · order created for wallet payments",
        pr: {
          ref: "#2248",
          title: "Create orders for wallet payments",
          state: "merged",
          checks: "29 checks passed",
        },
        entry: { at: "Mon 16:20", kind: "merged", text: "Merged #2248 after Jonas’s review" },
      },
    ],
  },
  {
    at: "Tue 11:15",
    when: "upgrade",
    headline: "The Ledger team merged the refunds-service PR.",
    steps: [
      {
        task: "t8",
        status: "done",
        now: "Merged by Priya · Ledger team",
        pr: {
          ref: "refunds-service#418",
          title: "Read v18 charge.refunded events",
          state: "merged",
          checks: "8 checks passed",
        },
        entry: {
          at: "Tue 11:15",
          kind: "merged",
          text: "Priya Shah approved and merged refunds-service#418",
        },
      },
    ],
  },
  {
    at: "Tue 11:30",
    headline: "Everything is merged. Proving it on real devices now.",
    steps: [
      {
        task: "t6",
        status: "working",
        now: "Paying in test mode on iPhone 15 Safari and Pixel 8 Chrome",
        entry: { at: "Tue 11:30", kind: "start", text: "Started on staging with Stripe test mode" },
      },
    ],
  },
  {
    at: "Tue 15:55",
    headline: "Proof recorded on both devices. Rolling out to 10% of shoppers.",
    steps: [
      {
        task: "t6",
        status: "done",
        now: "Proof attached · 14 of 14 checks",
        entry: {
          at: "Tue 15:50",
          kind: "proof",
          text: "Proof: two recordings and 14 of 14 payment checks",
        },
        proof: [
          {
            label: "iPhone 15 · Safari 18",
            detail: "Apple Pay, €42.80, order NW-58213, receipt shows Apple Pay ·· 4242",
          },
          {
            label: "Pixel 8 · Chrome 131",
            detail: "Google Pay, €17.35, order NW-58214, receipt shows Google Pay ·· 1881",
          },
          { label: "No wallet", detail: "Desktop Firefox: no button, card form unchanged" },
        ],
      },
      {
        task: "t7",
        status: "working",
        now: "wallet_pay at 10% · watching payment errors for 24h",
        entry: { at: "Tue 15:55", kind: "flag", text: "Turned wallet_pay on for 10% of shoppers" },
      },
    ],
  },
  {
    at: "Wed 16:00",
    headline: "Delivered. Wallet payments are live for every shopper.",
    steps: [
      {
        task: "t7",
        status: "done",
        now: "wallet_pay at 100% · errors 0.2%",
        entry: {
          at: "Wed 16:00",
          kind: "flag",
          text: "24h at 10%: 1,240 wallet checkouts, 0.2% errors (cards: 0.3%). Turned on for everyone.",
        },
      },
    ],
  },
];

/** What the goal's page says once it is delivered. */
export const OUTCOME = {
  at: "Wed Dec 16",
  early: "30 days before the sale",
  facts: [
    { value: "18%", label: "of checkouts used a wallet on day one" },
    { value: "0.2%", label: "payment errors, cards are at 0.3%" },
    { value: "6", label: "PRs merged, each reviewed by a person" },
    { value: "1", label: "decision asked of you" },
  ],
};

// ---------- Other goals, for the index ----------

export interface OtherGoal {
  readonly id: string;
  readonly title: string;
  readonly project: string;
  readonly done: number;
  readonly total: number;
  readonly status: "moving" | "delivered" | "waiting";
  readonly line: string;
  readonly due: string;
  readonly faces: readonly AgentId[];
}

export const OTHER_GOALS: readonly OtherGoal[] = [
  {
    id: "g-refunds",
    title: "Gift cards can be refunded end to end",
    project: "Storefront",
    done: 4,
    total: 6,
    status: "moving",
    line: "Addressing Jonas’s review on the refund ledger PR",
    due: "Dec 23",
    faces: ["hooks"],
  },
  {
    id: "g-returns",
    title: "Depot staff take returns without calling a manager",
    project: "Depot ops",
    done: 1,
    total: 5,
    status: "waiting",
    line: "Waits for Field app 4.2 to reach the depots on Thu",
    due: "Jan 29",
    faces: [],
  },
  {
    id: "g-suite",
    title: "The test suite runs in under 6 minutes, with no flakes",
    project: "Platform",
    done: 9,
    total: 9,
    status: "delivered",
    line: "Delivered Dec 8 · 30 runs, median 5m 12s, 0 flaky",
    due: "Dec 11",
    faces: [],
  },
];

export const LINEAR_MARK_PATH =
  "M1.924 2.786667A7.988 7.988 0 0 1 7.993333 0C12.416 0 16 3.584 16 8.006c0 2.426667-1.08 4.602-2.786667 6.07L1.924667 2.786667ZM1.211333 3.750667l11.037333 11.037333c-.349333.22-.716667.413333-1.1.577333L.634 4.851333c.164667-.383333.358-.750667.577333-1.1ZM.214667 6.108667l9.676667 9.676667c-.473333.114667-.962.188-1.463333.214667L0 7.572a8 8 0 0 1 .214667-1.463333Zm-.113333 3.241333 6.548667 6.549333a8.013333 8.013333 0 0 1-6.549333-6.549333Z";

export const GITHUB_MARK_PATH =
  "M8 .198c-4.42 0-8 3.582-8 8 0 3.535333 2.292 6.533333 5.47 7.59.4.075333.546667-.172.546667-.384667 0-.19-.006667-.693333-.01-1.36-2.225333.482667-2.694667-1.073333-2.694667-1.073333C2.948 12.046667 2.422 11.8 2.422 11.8c-.724667-.496.056-.486.056-.486 .803333.056 1.225333 .824 1.225333 .824 .713333 1.223333 1.872667 .87 2.33.665333.072-.517333.278-.87.506667-1.07-1.776667-.2-3.644-.888-3.644-3.953333 0-.873333.31-1.586667 .823333-2.146667-.09-.202-.36-1.015333.07-2.117333 0 0 .67-.214667 2.2 .82.64-.178 1.32-.266 2-.27 .68.004 1.36.092 2 .27 1.52-1.034667 2.19-.82 2.19-.82.43 1.102.16 1.915333.08 2.117333.51.56 .82 1.273333 .82 2.146667 0 3.073333-1.87 3.75-3.65 3.946667.28.24.54 .730667.54 1.48 0 1.070667-.01 1.930667-.01 2.190667 0 .21.14.46.55.38C13.71 14.728 16 11.728 16 8.198c0-4.418-3.582-8-8-8";
