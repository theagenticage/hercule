import { describe, expect, it } from "vitest";
import { CLI, NOUNS } from "./cli";
import { OPERATIONS } from "./operations";

/**
 * The CLI table, read structurally.
 *
 * The test declares the shape it depends on instead of importing the table's
 * own types, so it checks what the values contain: a row is either hidden, or
 * it has a command spelling, help, examples and a line per field.
 */
interface FieldRow {
  readonly positional?: true;
  readonly hidden?: true;
  readonly stdin?: true;
  readonly skillFolder?: true;
  readonly oneSkillOnly?: true;
  readonly flag?: string;
  readonly help?: string;
  readonly resolves?: string;
  readonly oneOf?: ReadonlyArray<ObjectRow & { readonly help?: string }>;
}

interface ObjectRow {
  readonly fixed: Record<string, string>;
  readonly flags: Record<string, FieldRow>;
}

interface Row {
  readonly hidden?: true;
  readonly command?: string;
  readonly help?: string;
  readonly examples?: ReadonlyArray<{
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string;
  }>;
  readonly fields?: Record<string, FieldRow>;
  readonly errors?: Record<string, string | undefined>;
}

const table: Record<string, Row> = CLI;
const nouns: Record<string, { readonly summary?: string; readonly flow?: string }> = NOUNS;

const rows = Object.entries(table);
const visible = rows.filter(([, row]) => row.hidden !== true);

/**
 * Returns every field that a visible row puts on the command line, as
 * `[operation id, field name, row]`, so the name of a failing test includes the
 * field. Hidden fields are left out, like hidden rows. A field filled from
 * several flags is listed once per flag, named `<field>.<key>`, and so is a
 * field of several shapes, once per flag of each entry.
 */
const listVisibleFields = (): ReadonlyArray<[string, string, FieldRow]> =>
  visible.flatMap(([id, row]) =>
    Object.entries(row.fields ?? {})
      .filter(([, field]) => field.hidden !== true)
      .flatMap(([name, field]): Array<[string, string, FieldRow]> => {
        return field.oneOf === undefined
          ? [[id, name, field]]
          : field.oneOf.flatMap((object) =>
              Object.entries(object.flags).map(([key, keyRow]): [string, string, FieldRow] => [
                id,
                `${name}.${key}`,
                keyRow,
              ]),
            );
      }),
  );

/** Returns the `resolves` value of every visible field, keyed `<operation> <field>`. */
const collectResolvers = (): Record<string, string | undefined> =>
  Object.fromEntries(
    listVisibleFields().map(([id, name, field]) => [`${id} ${name}`, field.resolves]),
  );

/** The operations a programmatic client calls and a terminal never does. */
const HIDDEN = [
  "auth.login",
  "auth.logout",
  "auth.wsTicket",
  "attachment.create",
  "attachment.readContent",
  "attachment.delete",
  "task.undoTryAgain",
  "task.readAttention",
  "workspace.readFileDiffs",
  "externalEntity.countInbox",
  "externalEntity.readInboxOutline",
  "externalEntity.suggestInboxValues",
  "externalEntity.readCards",
  "externalEntity.undoTakeOn",
  "externalEntity.undoTakeOnTogether",
  "externalEntity.reportAttention",
  "mcpServer.finishSignIn",
  "session.markSeen",
];

/** The command spelling of every visible operation, as the spec's command table lists it. */
const COMMANDS: Record<string, string> = {
  "setup.read": "setup read",
  "setup.complete": "setup complete",

  "apiKey.query": "api-key list",
  "apiKey.create": "api-key create",
  "apiKey.revoke": "api-key revoke",

  "user.read": "user read",
  "user.setPassword": "user set-password",

  "settings.read": "settings read",
  "settings.update": "settings update",

  "profile.query": "profile list",
  "profile.read": "profile read",
  "profile.create": "profile create",
  "profile.update": "profile update",
  "profile.delete": "profile delete",

  "secret.query": "secret list",
  "secret.set": "secret set",
  "secret.delete": "secret delete",

  "task.query": "task list",
  "task.queryBoard": "task board",
  "task.read": "task read",
  "task.readDetail": "task details",
  "task.create": "task create",
  "task.update": "task update",
  "task.reportStage": "task report",
  "task.move": "task move",
  "task.merge": "task merge",
  "task.linkEntity": "task link",
  "task.unlinkEntity": "task unlink",
  "task.addBlocker": "task block",
  "task.removeBlocker": "task unblock",
  "task.checkMerge": "task check-merge",
  "task.delete": "task delete",

  "notification.query": "notification list",
  "notification.read": "notification read",
  "notification.create": "notification create",
  "notification.withdraw": "notification withdraw",
  "permission.decide": "permission decide",
  "permission.request": "permission request",
  "notification.act": "notification act",
  "signal.query": "signal list",
  "signal.read": "signal read",
  "signal.raise": "signal raise",
  "signal.act": "signal act",
  "signal.handOff": "signal hand-off",
  "signal.withdraw": "signal withdraw",
  "signal.markDone": "signal done",
  "externalEntity.queryInbox": "entity list",
  "externalEntity.read": "entity read",
  "externalEntity.readInboxGroup": "entity group",
  "externalEntity.readBlocks": "entity blocks",
  "externalEntity.readChanges": "entity changes",
  "externalEntity.readReviewThreads": "entity review-threads",
  "externalEntity.listForTask": "entity linked",
  "externalEntity.takeOn": "entity take-on",
  "externalEntity.matchProject": "entity match-project",
  "externalEntity.takeOnTogether": "entity take-on-together",
  "externalEntity.handOff": "entity hand-off",
  "externalEntity.undoHandOff": "entity undo-hand-off",
  "externalEntity.dismiss": "entity dismiss",
  "externalEntity.restore": "entity restore",
  "externalEntity.search": "entity search",
  "externalEntity.listSuggestions": "entity suggestions",
  "externalEntity.addToWork": "entity add-to-work",
  "externalEntity.link": "entity link",
  "externalEntity.unlink": "entity unlink",
  "ignoreRule.query": "ignore-rule list",
  "ignoreRule.create": "ignore-rule create",
  "ignoreRule.delete": "ignore-rule delete",
  "discussion.query": "discussion list",
  "discussion.read": "discussion read",
  "discussion.create": "discussion create",
  "discussion.post": "discussion post",

  "initiative.query": "initiative list",
  "initiative.read": "initiative read",
  "initiative.create": "initiative create",
  "initiative.update": "initiative update",
  "initiative.close": "initiative close",
  "initiative.reopen": "initiative reopen",
  "initiative.delete": "initiative delete",

  "project.query": "project list",
  "project.read": "project read",
  "project.create": "project create",
  "project.update": "project update",
  "project.delete": "project delete",

  "resource.query": "resource list",
  "resource.read": "resource read",
  "resource.listBranches": "resource list-branches",
  "resource.create": "resource create",
  "resource.update": "resource update",
  "resource.delete": "resource delete",

  "workspace.query": "workspace list",
  "workspace.read": "workspace read",
  "workspace.provision": "workspace provision",
  "workspace.attach": "workspace attach",
  "workspace.inspect": "workspace inspect",
  "workspace.readChanges": "workspace changes",
  "workspace.readFileDiff": "workspace diff",
  "workspace.dispose": "workspace dispose",
  "workspace.disposeMany": "workspace dispose-many",
  "workspace.detach": "workspace detach",

  "event.query": "event list",
  "event.read": "event read",
  "event.countByConnection": "event count",
  "event.emit": "event emit",
  "event.enrich": "event enrich",

  "subscription.query": "subscription list",
  "subscription.create": "subscription create",
  "subscription.cancel": "subscription cancel",

  "workflow.query": "workflow list",
  "workflow.read": "workflow read",
  "workflow.create": "workflow create",
  "workflow.update": "workflow update",
  "workflow.delete": "workflow delete",
  "workflow.validate": "workflow validate",

  "trigger.pause": "trigger pause",
  "trigger.query": "trigger list",
  "trigger.resume": "trigger resume",

  "workflowAction.query": "workflow-action list",

  "eventKind.query": "event-kind list",

  "run.start": "run start",
  "run.rerun": "run rerun",
  "run.query": "run list",
  "run.read": "run read",
  "run.cancel": "run cancel",
  "runner.query": "runner list",
  "runner.read": "runner read",
  "runner.update": "runner update",
  "runnerMetrics.query": "runner metrics",
  "runner.drain": "runner drain",
  "runner.undrain": "runner undrain",
  "runner.retire": "runner retire",
  "runner.probe": "runner probe",
  "runner.refreshFacts": "runner refresh-facts",
  "runner.installHarness": "runner install-harness",
  "runner.createJoinToken": "runner join-token create",
  "runner.queryJoinTokens": "runner join-token list",
  "runner.revokeJoinToken": "runner join-token revoke",

  "plugin.query": "plugin list",
  "plugin.read": "plugin read",
  "plugin.enable": "plugin enable",
  "plugin.disable": "plugin disable",
  "plugin.retry": "plugin retry",
  "plugin.resetState": "plugin reset-state",
  "plugin.configure": "plugin configure",
  "plugin.updateIntake": "plugin update-intake",

  "harness.query": "harness list",
  "provider.query": "provider list",
  "providerAccount.query": "provider-account list",
  "providerAccount.read": "provider-account read",
  "providerAccount.create": "provider-account create",
  "providerAccount.update": "provider-account update",
  "providerAccount.delete": "provider-account delete",
  "providerAccount.signIn": "provider-account sign-in",
  "providerAccount.submitSignInCode": "provider-account submit-sign-in-code",
  "providerAccount.readCatalog": "provider-account read-catalog",
  "providerAccount.refresh": "provider-account refresh",
  "modelProfile.create": "model-profile create",
  "modelProfile.delete": "model-profile delete",
  "modelProfile.query": "model-profile list",
  "modelProfile.read": "model-profile read",
  "modelProfile.update": "model-profile update",

  "connection.query": "connection list",
  "connection.read": "connection read",
  "connection.create": "connection create",
  "connection.update": "connection update",
  "connection.delete": "connection delete",
  "connection.setCredentials": "connection set-credentials",
  "connection.listChoices": "connection list-choices",
  "connection.startOAuth": "connection start-oauth",
  "connection.finishOAuth": "connection finish-oauth",
  "connection.startDeviceFlow": "connection start-device-flow",
  "connection.pollDeviceFlow": "connection poll-device-flow",

  "agent.query": "agent list",
  "agent.read": "agent read",
  "agent.create": "agent create",
  "agent.update": "agent update",
  "agent.delete": "agent delete",

  "assistant.query": "assistant list",
  "assistant.read": "assistant read",
  "assistant.create": "assistant create",
  "assistant.update": "assistant update",
  "assistant.delete": "assistant delete",
  "memory.list": "memory list",
  "memory.search": "memory search",
  "memory.read": "memory read",
  "memory.write": "memory write",
  "memory.append": "memory append",
  "memory.delete": "memory delete",
  "wikiPage.query": "wiki-page list",
  "wikiPage.read": "wiki-page read",
  "wikiPage.create": "wiki-page create",
  "wikiPage.update": "wiki-page update",
  "wikiPage.archive": "wiki-page archive",
  "wikiPage.restore": "wiki-page restore",

  "skill.query": "skill list",
  "skill.read": "skill read",
  "skill.import": "skill import",
  "skill.propose": "skill propose",
  "skill.delete": "skill delete",
  "skill.check": "skill check",
  "skill.diff": "skill diff",
  "skill.apply": "skill apply",
  "skill.reject": "skill reject",
  "skill.applyUpdates": "skill apply-updates",

  "mcpServer.query": "mcp-server list",
  "mcpServer.read": "mcp-server read",
  "mcpServer.create": "mcp-server create",
  "mcpServer.update": "mcp-server update",
  "mcpServer.delete": "mcp-server delete",
  "mcpServer.check": "mcp-server check",
  "mcpServer.setToken": "mcp-server set-token",
  "mcpServer.startSignIn": "mcp-server sign-in",

  "conversation.query": "conversation list",
  "conversation.read": "conversation read",
  "conversation.queryMessages": "conversation message list",
  "conversation.send": "conversation send",

  "session.query": "session list",
  "session.read": "session read",
  "session.querySubagents": "session subagent list",
  "session.querySkills": "session skill list",
  "session.previewSkills": "session skill preview",
  "session.spawn": "session spawn",
  "session.update": "session update",
  "session.input": "session input",
  "session.interrupt": "session interrupt",
  "session.respondToApprovalRequest": "session respond-to-approval-request",
  "session.respondToQuestion": "session respond-to-question",
  "session.stop": "session stop",
  "session.continue": "session continue",
  "session.moveToTask": "session move-to-task",
  "session.markUnread": "session mark-unread",
  "session.snooze": "session snooze",
  "session.unsnooze": "session unsnooze",
  "session.markDone": "session done",
  "session.reopen": "session reopen",
  "session.archive": "session archive",

  "input.query": "input list",
  "input.update": "input update",
  "input.cancel": "input cancel",
  "input.steer": "input steer",

  "reviewComment.create": "review-comment add",
  "reviewComment.query": "review-comment list",
  "reviewComment.read": "review-comment read",
  "reviewComment.update": "review-comment update",
  "reviewComment.publish": "review-comment publish",
  "reviewComment.delete": "review-comment delete",

  "transcript.read": "transcript read",
  "transcript.query": "transcript list",

  "controller.read": "controller read",
  "controller.update": "controller update",
  "controller.createPromotionToken": "controller promotion-token create",
};

/**
 * Every field whose value is read from stdin rather than given inline, keyed
 * `<operation> <field>`. A command has one stdin channel, so `user.setPassword`
 * and `modelProfile.update` are left out here and checked on their own below:
 * they are the two commands that read two fields, one per line.
 */
const STDIN_FIELDS = [
  "setup.complete password",
  "secret.set value",
  "connection.create credentials",
  "connection.setCredentials credentials",
  "connection.startOAuth clientValues",
  "connection.finishOAuth callbackQuery",
  "task.create description",
  "task.update description",
  "notification.create body",
  "signal.raise blocks",
  "signal.act text",
  "discussion.create text",
  "discussion.post text",
  "project.create description",
  "project.update description",
  "agent.create systemPrompt",
  "agent.update systemPrompt",
  "assistant.create systemPrompt",
  "assistant.update systemPrompt",
  "conversation.send text",
  "session.spawn prompt",
  "session.continue prompt",
  "session.input text",
  "input.update text",
  "reviewComment.create body",
  "reviewComment.update body",
  "mcpServer.create source.token",
  "mcpServer.setToken token",
  "plugin.configure config",
  "providerAccount.create credentials",
  "providerAccount.update credentials",
  "workflow.create source",
  "workflow.update source",
  "workflow.validate source",
  "run.start source",
  "memory.write body",
  "memory.append body",
  "wikiPage.create body",
  "wikiPage.update body",
];

/** Every field that accepts an id tail, and the list operation that resolves the tail to a full id. */
const RESOLVES: Record<string, string> = {
  "apiKey.revoke id": "apiKey.query",

  "profile.read id": "profile.query",
  "profile.update id": "profile.query",
  "profile.delete id": "profile.query",

  "task.read id": "task.query",
  "task.update id": "task.query",
  "task.readDetail id": "task.query",
  "task.linkEntity id": "task.query",
  "task.unlinkEntity id": "task.query",
  "task.merge id": "task.query",
  "task.merge intoTaskId": "task.query",
  "task.move id": "task.query",
  "task.move projectId": "project.query",
  "task.move afterTaskId": "task.query",
  "task.move initiativeId": "initiative.query",
  "task.query projectId": "project.query",
  "task.create projectId": "project.query",
  "task.update projectId": "project.query",
  "task.query initiativeId": "initiative.query",
  "task.create initiativeId": "initiative.query",
  "task.update initiativeId": "initiative.query",
  "task.addBlocker id": "task.query",
  "task.addBlocker blockedByTaskId": "task.query",
  "task.removeBlocker id": "task.query",
  "task.removeBlocker blockedByTaskId": "task.query",
  "task.checkMerge id": "task.query",
  "task.checkMerge intoTaskId": "task.query",
  "task.delete id": "task.query",
  "externalEntity.listForTask taskId": "task.query",

  "notification.read id": "notification.query",
  "notification.withdraw id": "notification.query",
  "notification.act id": "notification.query",
  "signal.read id": "signal.query",
  "signal.act id": "signal.query",
  "signal.handOff id": "signal.query",
  "signal.handOff workflowId": "workflow.query",
  "signal.withdraw id": "signal.query",
  "signal.markDone signalIds": "signal.query",
  "externalEntity.handOff workflowId": "workflow.query",
  "externalEntity.handOff connectionId": "connection.query",
  "externalEntity.undoHandOff runId": "run.query",
  "externalEntity.addToWork projectId": "project.query",
  "ignoreRule.delete id": "ignoreRule.query",
  "discussion.read id": "discussion.query",
  "discussion.post id": "discussion.query",

  "initiative.read id": "initiative.query",
  "initiative.update id": "initiative.query",
  "initiative.close id": "initiative.query",
  "initiative.reopen id": "initiative.query",
  "initiative.delete id": "initiative.query",
  "initiative.query projectId": "project.query",
  "initiative.create projectId": "project.query",
  "initiative.update projectId": "project.query",

  "project.read id": "project.query",
  "project.update id": "project.query",
  "project.delete id": "project.query",
  "project.create modelProfileId": "modelProfile.query",
  "project.update modelProfileId": "modelProfile.query",
  "project.create mcpServerIds": "mcpServer.query",
  "project.update mcpServerIds": "mcpServer.query",

  "resource.query projectId": "project.query",
  "resource.read id": "resource.query",
  "resource.listBranches id": "resource.query",
  "resource.listBranches runnerId": "runner.query",
  "resource.update id": "resource.query",
  "resource.delete id": "resource.query",

  "workspace.query projectId": "project.query",
  "workspace.read id": "workspace.query",
  "workspace.inspect id": "workspace.query",
  "workspace.readChanges id": "workspace.query",
  "workspace.readFileDiff id": "workspace.query",
  "workspace.provision resourceId": "resource.query",
  "workspace.provision runnerId": "runner.query",
  "workspace.attach resourceId": "resource.query",
  "workspace.attach runnerId": "runner.query",
  "workspace.dispose id": "workspace.query",
  "workspace.disposeMany items": "workspace.query",
  "workspace.detach id": "workspace.query",

  "workflow.read id": "workflow.query",
  "workflow.update id": "workflow.query",
  "workflow.delete id": "workflow.query",

  "event.query runnerId": "runner.query",

  "event.query workflowId": "workflow.query",

  "trigger.pause workflowId": "workflow.query",
  "trigger.query workflowId": "workflow.query",
  "trigger.resume workflowId": "workflow.query",

  "run.start workflowId": "workflow.query",
  "run.query workflowId": "workflow.query",
  "run.read id": "run.query",
  "run.cancel id": "run.query",
  "run.rerun id": "run.query",
  "run.query originalRunId": "run.query",

  "runner.read id": "runner.query",
  "runner.update id": "runner.query",
  "runnerMetrics.query runnerId": "runner.query",
  "runner.drain id": "runner.query",
  "runner.undrain id": "runner.query",
  "runner.retire id": "runner.query",
  "runner.probe id": "runner.query",
  "runner.probe providerAccountId": "providerAccount.query",
  "runner.refreshFacts id": "runner.query",
  "runner.installHarness id": "runner.query",
  "runner.revokeJoinToken id": "runner.queryJoinTokens",

  "providerAccount.read id": "providerAccount.query",
  "providerAccount.update id": "providerAccount.query",
  "providerAccount.delete id": "providerAccount.query",
  "providerAccount.signIn id": "providerAccount.query",
  "providerAccount.submitSignInCode id": "providerAccount.query",
  "providerAccount.readCatalog id": "providerAccount.query",
  "providerAccount.refresh id": "providerAccount.query",

  "modelProfile.create copyFromId": "modelProfile.query",
  "modelProfile.delete id": "modelProfile.query",
  "modelProfile.read id": "modelProfile.query",
  "modelProfile.update id": "modelProfile.query",

  "connection.read id": "connection.query",
  "connection.update id": "connection.query",
  "connection.delete id": "connection.query",
  "connection.setCredentials id": "connection.query",
  "connection.listChoices id": "connection.query",

  "agent.query permissionProfileId": "profile.query",
  "agent.read id": "agent.query",
  "agent.create providerAccountId": "providerAccount.query",
  "agent.create permissionProfileId": "profile.query",
  "agent.update id": "agent.query",
  "agent.update providerAccountId": "providerAccount.query",
  "agent.update permissionProfileId": "profile.query",
  "agent.delete id": "agent.query",

  "assistant.read id": "assistant.query",
  "assistant.create providerAccountId": "providerAccount.query",
  "assistant.create permissionProfileId": "profile.query",
  "assistant.update id": "assistant.query",
  "assistant.update providerAccountId": "providerAccount.query",
  "assistant.update permissionProfileId": "profile.query",
  "assistant.delete id": "assistant.query",

  "memory.list id": "assistant.query",
  "memory.search id": "assistant.query",
  "memory.read id": "assistant.query",
  "memory.write id": "assistant.query",
  "memory.append id": "assistant.query",
  "memory.delete id": "assistant.query",
  "wikiPage.read id": "wikiPage.query",
  "wikiPage.update id": "wikiPage.query",
  "wikiPage.archive id": "wikiPage.query",
  "wikiPage.restore id": "wikiPage.query",

  "mcpServer.create source.connectionId": "connection.query",
  "mcpServer.read id": "mcpServer.query",
  "mcpServer.update id": "mcpServer.query",
  "mcpServer.update source.connectionId": "connection.query",
  "mcpServer.delete id": "mcpServer.query",
  "mcpServer.check id": "mcpServer.query",
  "mcpServer.setToken id": "mcpServer.query",
  "mcpServer.startSignIn id": "mcpServer.query",

  "conversation.query assistantId": "assistant.query",
  "conversation.read id": "conversation.query",
  "conversation.queryMessages id": "conversation.query",
  "conversation.send id": "conversation.query",

  "session.query agentId": "agent.query",
  "session.query conversationId": "conversation.query",
  "session.query permissionProfileId": "profile.query",
  "session.query runId": "run.query",
  "session.query runnerId": "runner.query",
  "session.query taskId": "task.query",
  "session.spawn agentId": "agent.query",
  "session.spawn providerAccountId": "providerAccount.query",
  "session.spawn permissionProfileId": "profile.query",
  "session.spawn projectId": "project.query",
  "session.spawn runnerId": "runner.query",
  "session.spawn taskId": "task.query",
  "session.spawn mcpServerIds": "mcpServer.query",
  "session.update mcpServerIds": "mcpServer.query",
  "session.read id": "session.query",
  "session.querySubagents id": "session.query",
  "session.querySkills id": "session.query",
  "session.update id": "session.query",
  "session.input id": "session.query",
  "session.interrupt id": "session.query",
  // Matched among the subagents of the session the command names.
  "session.interrupt subagentId": "session.querySubagents",
  "session.respondToApprovalRequest id": "session.query",
  "session.respondToQuestion id": "session.query",
  "session.stop id": "session.query",
  "session.continue id": "session.query",
  "session.moveToTask id": "session.query",
  "session.moveToTask taskId": "task.query",
  "session.markUnread id": "session.query",
  "session.snooze sessionIds": "session.query",
  "session.unsnooze sessionIds": "session.query",
  "session.markDone sessionIds": "session.query",
  "session.archive sessionIds": "session.query",
  "session.query workspaceId": "workspace.query",
  "session.reopen sessionIds": "session.query",

  "input.query id": "session.query",
  "input.update id": "session.query",
  "input.cancel id": "session.query",
  "input.steer id": "session.query",
  "session.input context": "reviewComment.query",

  "reviewComment.create id": "session.query",
  "reviewComment.query id": "session.query",

  "transcript.read id": "session.query",
  "transcript.query sessionId": "session.query",
  "transcript.query agentId": "agent.query",
  "transcript.read subagentId": "session.querySubagents",

  "session.previewSkills runnerId": "runner.query",
  "session.previewSkills resourceId": "resource.query",
};

describe("the CLI table", () => {
  it("has a row for every operation and no row for anything else", () => {
    expect(Object.keys(table).sort()).toEqual(Object.keys(OPERATIONS).sort());
  });

  it("hides exactly the operations with no command", () => {
    const hidden = rows.filter(([, row]) => row.hidden === true).map(([id]) => id);
    expect(hidden.sort()).toEqual([...HIDDEN].sort());
  });

  it("spells every visible command the way the command table does", () => {
    const spelled = Object.fromEntries(visible.map(([id, row]) => [id, row.command]));
    expect(spelled).toEqual(COMMANDS);
  });
});

describe("the contents of a visible row", () => {
  it("gives every row a non-empty purpose", () => {
    for (const [id, row] of visible) {
      expect(row.help?.trim(), `${id} has no help`).toBeTruthy();
    }
  });

  it("gives every row at least one example", () => {
    for (const [id, row] of visible) {
      expect(row.examples?.length ?? 0, `${id} has no example`).toBeGreaterThan(0);
    }
  });

  it("gives every example a command line", () => {
    for (const [id, row] of visible) {
      for (const [index, example] of (row.examples ?? []).entries()) {
        expect(Array.isArray(example.args), `${id} example ${index} has no args`).toBe(true);
      }
    }
  });

  it("starts every purpose with a sentence of at most 100 characters", () => {
    // The noun's help screen prints the first sentence of each verb's purpose,
    // so a long first sentence is unreadable there.
    for (const [id, row] of visible) {
      const first = /^.*?[.!?](?=\s|$)/.exec(row.help ?? "")?.[0] ?? row.help ?? "";
      expect(
        first.length,
        `${id} opens with ${first.length} characters: ${first}`,
      ).toBeLessThanOrEqual(100);
    }
  });

  it("gives every field a non-empty line", () => {
    for (const [id, name, field] of listVisibleFields()) {
      expect(field.help?.trim(), `${id} field ${name} has no help`).toBeTruthy();
    }
  });
});

describe("the nouns", () => {
  it("summarises every root noun of a visible command", () => {
    for (const [id, row] of visible) {
      const noun = (row.command ?? "").split(" ")[0] ?? "";
      expect(nouns[noun], `${id} is under the noun ${noun}, which has no entry`).toBeDefined();
      expect(nouns[noun]?.summary?.trim(), `the noun ${noun} has no summary`).toBeTruthy();
    }
  });
});

describe("the stdin fields", () => {
  it("marks exactly the fields the spec lists", () => {
    const marked = listVisibleFields()
      .filter(
        ([id, , field]) =>
          field.stdin === true && id !== "user.setPassword" && id !== "modelProfile.update",
      )
      .map(([id, name]) => `${id} ${name}`);
    expect(marked.sort()).toEqual([...STDIN_FIELDS].sort());
  });

  it("reads both passwords of user set-password from stdin", () => {
    const marked = Object.entries(table["user.setPassword"]?.fields ?? {})
      .filter(([, field]) => field.stdin === true)
      .map(([name]) => name);
    expect(marked.sort()).toEqual(["current", "next"]);
  });

  it("reads the sections and the dismissed models of model-profile update from stdin", () => {
    const marked = Object.entries(table["modelProfile.update"]?.fields ?? {})
      .filter(([, field]) => field.stdin === true)
      .map(([name]) => name);
    expect(marked.sort()).toEqual(["accounts", "dismissedNewModels"]);
  });
});

describe("the resolvers", () => {
  it("declares the list operation that resolves each field's id tail", () => {
    const named = Object.fromEntries(
      Object.entries(collectResolvers()).filter(([, target]) => target !== undefined),
    );
    expect(named).toEqual(RESOLVES);
  });

  it("leaves an id unresolved when no list operation returns it", () => {
    for (const name of [
      "event.read id",
      "event.enrich id",
      "subscription.cancel id",
      "plugin.configure id",
      "input.update inputId",
      "reviewComment.read id",
      "reviewComment.update id",
      "reviewComment.publish id",
      "reviewComment.delete id",
      "discussion.query resourceId",
      "discussion.query sessionId",
      "discussion.read fromPostId",
      "discussion.create resourceId",
      "workspace.readChanges checkoutId",
      "workspace.readFileDiff checkoutId",
    ]) {
      expect(collectResolvers()[name], `${name} should take a full id`).toBeUndefined();
    }
  });
});

/**
 * Checks that `hercule session spawn` documents the project and the workspace
 * a thread can be started in.
 */
describe("spawning a thread from a terminal", () => {
  it("documents the project and the workspace", () => {
    const row = table["session.spawn"];
    const flags = Object.values(row?.fields ?? {})
      .map((field) => field.flag)
      .filter((flag): flag is string => flag !== undefined);

    for (const flag of ["project", "workspace"]) {
      expect(flags, `hercule session spawn has no --${flag}`).toContain(flag);
    }
  });

  /**
   * The workspace is a single field, and no other flag selects its kind. So
   * its help line has to mention every kind a caller can write.
   */
  it("shows every kind of workspace, in the line and in the examples", () => {
    const row = table["session.spawn"];
    const line = row?.fields?.["workspace"]?.help ?? "";
    for (const kind of ["primary", "ephemeral", "existing"]) {
      expect(line, `the --workspace line does not mention ${kind}`).toContain(kind);
      expect(
        (row?.examples ?? []).some((example) => example.args.join(" ").includes(kind)),
        `no example spawns into a ${kind} workspace`,
      ).toBe(true);
    }
  });
});

/**
 * The slice-2 rows for assistants and their conversations: deleting an
 * assistant, reading a conversation's messages, sending one, and listing a
 * conversation's sessions.
 */
describe("the assistant and conversation rows", () => {
  // The delete never waits for a session to stop, so it is never refused
  // for one, and the row explains no refusal.
  it("deletes an assistant by its id, and says the delete does not wait for its session", () => {
    const row = table["assistant.delete"];
    expect(row?.fields?.["id"]?.positional).toBe(true);
    expect(row?.errors).toBeUndefined();
    expect(row?.help).toContain("does not wait");
    expect(row?.examples?.map((example) => example.args)).toContainEqual(["1f3a9c2e"]);
  });

  it("lists a conversation's messages by its id", () => {
    const row = table["conversation.queryMessages"];
    expect(row?.fields?.["id"]?.positional).toBe(true);
    expect(row?.examples?.map((example) => example.args)).toContainEqual(["7b41d0a5"]);
  });

  it("sends the text from stdin", () => {
    const row = table["conversation.send"];
    expect(row?.fields?.["id"]?.positional).toBe(true);
    expect(row?.fields?.["text"]?.stdin).toBe(true);
    expect(
      row?.examples?.some(
        (example) => example.args.join(" ") === "7b41d0a5" && example.stdin !== undefined,
      ),
      "no example sends a message to 7b41d0a5 from stdin",
    ).toBe(true);
  });

  it("lets session list filter by conversation", () => {
    const row = table["session.query"];
    expect(row?.fields?.["conversationId"]).toEqual({
      flag: "conversation",
      help: "Only the sessions of this conversation, by its id or a tail of eight or more characters; find it with `hercule conversation list`.",
      resolves: "conversation.query",
    });
    expect(row?.examples?.map((example) => example.args)).toContainEqual([
      "--conversation",
      "7b41d0a5",
      "--limit",
      "1",
    ]);
  });
});

/**
 * The operations only the user may call. The controller refuses a session
 * token for each of them with 403 `forbidden`, even when the session's profile
 * holds the operation's grant, so requesting that grant can never help.
 */
const USER_ONLY = [
  "apiKey.query",
  "apiKey.create",
  "apiKey.revoke",
  "user.read",
  "user.setPassword",
  "settings.read",
  "settings.update",
  "secret.query",
  "secret.set",
  "secret.delete",
  "controller.read",
  "controller.update",
  "conversation.send",
  "signal.act",
  "signal.handOff",
  "signal.markDone",
  "task.merge",
  "initiative.create",
  "initiative.update",
  "initiative.close",
  "initiative.reopen",
  "initiative.delete",
  "session.moveToTask",
  "session.markUnread",
  "session.snooze",
  "session.unsnooze",
];

/**
 * A session is refused with `forbidden`, never `unauthenticated`: its token is
 * valid. So the row explains the refusal under `forbidden`, where the help
 * would otherwise tell the agent to request the grant.
 */
describe("the refusals no grant lifts", () => {
  it.each(USER_ONLY)("tells a session to ask the user to run %s", (id) => {
    const forbidden = table[id]?.errors?.["forbidden"] ?? "";
    expect(forbidden, `${id} has no forbidden help`).toContain("only the user may make this call");
    expect(forbidden).toContain("ask the user to run the command");
  });

  it("explains no session refusal under unauthenticated", () => {
    for (const [id, row] of visible) {
      expect(row.errors?.["unauthenticated"] ?? "", id).not.toContain("session token");
    }
  });

  it("names the grants to request, and the profile rule no grant lifts, for a spawn and a fork", () => {
    const spawn = table["session.spawn"]?.errors?.["forbidden"] ?? "";
    const fork = table["session.continue"]?.errors?.["forbidden"] ?? "";
    for (const forbidden of [spawn, fork]) {
      expect(forbidden).toContain("you lack session.spawn, which a Permission Request can get you");
      expect(forbidden).toContain(
        "without thread.start, which a Permission Request can also get you",
      );
      expect(forbidden).not.toContain("only the user may");
    }
    expect(spawn).toContain("you are a session starting a Thread without thread.start");
    expect(spawn).toContain("a Thread may not use a profile that grants more than your own");
    expect(fork).toContain("you are a session forking a Thread without thread.start");
    expect(fork).toContain("a session may fork only a session on its own profile");
  });
});

/**
 * `hercule skill import <folder>` reads a folder instead of taking the
 * operation's fields one by one, and only the user may run it.
 */
describe("the skill import row", () => {
  const row = table["skill.import"];

  it("takes the skill folder in place of the name, and fills the source from the lock file", () => {
    expect(row?.fields?.["name"]?.skillFolder).toBe(true);
    expect(row?.fields?.["replace"]?.flag).toBe("replace");
    for (const name of ["sourceRepo", "sourcePath", "sourceBranch"]) {
      expect(row?.fields?.[name], `${name} should be hidden`).toEqual({ hidden: true });
    }
  });

  it("tells a session to ask the user, because only the user imports", () => {
    expect(row?.errors?.["forbidden"]).toBe(
      "Only the user imports skills, so a session token is refused whatever grants its profile holds. Propose the skill instead with `hercule skill propose <folder>`; the user applies it on the Skills screen.",
    );
  });
});

/** `hercule skill propose <folder>` takes one skill folder, and a session is the only caller. */
describe("the skill propose row", () => {
  const row = table["skill.propose"];

  it("takes one skill folder in place of the name", () => {
    expect(row?.fields?.["name"]?.skillFolder).toBe(true);
    expect(row?.fields?.["name"]?.oneSkillOnly).toBe(true);
  });

  it("tells the user to import instead, because only a session proposes", () => {
    expect(row?.errors?.["forbidden"]).toContain(
      "Only a session proposes a skill revision. Import your own skills instead",
    );
  });
});
