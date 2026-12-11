# Loadbearing privacy policy

_Last updated: 11 December 2026_

Loadbearing is a Forge app that runs entirely on Atlassian's infrastructure ("Runs on Atlassian" eligible). It has no servers of its own and sends no data outside Atlassian.

**What it stores.** For each assumption you add to a Confluence page, Loadbearing stores:
- the assumption text, the JQL queries and limits you typed;
- the Atlassian account ID of the owner you picked;
- the latest check result, a short history of state changes, and the keys and summaries of up to 25 dependent Jira issues.

This data lives in a Jira project property on your own site. A second small property per assumption (`loadbearing.notified.…`) holds only whether dependent issues were last told "broken" or "ok". Forge storage holds which project an assumption belongs to and, if you use **Load sample plan**, which sample page and issues it made. All of it is managed by Atlassian.

**What it does with it.** Loadbearing only uses this data to check the assumption against Jira, show the result, label and comment on dependent issues, and answer Rovo questions. It doesn't sell, share or analyse it.

**Who can see it.** Loadbearing reads Jira as the app, not as the person looking. Anyone who can open its Jira page, or ask its Rovo agent or MCP tools, can see every assumption on the site, including the keys and titles of dependent issues in projects they cannot open themselves.

**Deleting a block does not stop the checks.** If you delete a Loadbearing block from a page, or delete the page, the assumption stays stored on its Jira project. Loadbearing keeps checking it when Jira issues change and every hour, keeps listing it, and can still label and comment on its dependent issues. The app has no button to remove an assumption yet.

**Stopping and removing.**
- To stop everything, uninstall the app from both Jira and Confluence. Labels, comments and the stored project property stay on your site.
- To remove the stored data, ask your site admin to delete the `tripwire.assumptions` property of the Jira project, and any `loadbearing.notified.…` properties next to it (the first keeps the app's former name, Tripwire). Deleting `tripwire.assumptions` also stops the checks for every assumption stored on that project. If a Loadbearing block is still on a page, opening that page stores its assumption again, so delete the block first.

**Contact.** jhonnie.studio@gmail.com
