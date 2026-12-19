// Vendors the connectors probe knows how to reach.
//
// Everything here is configuration, not code: the probe runs one generic MCP
// client against every entry, which is the "one client covers the catalog"
// claim the POC exists to test. A vendor that needs a code path of its own is a
// finding to record, not something to special-case here.

export type VendorId = 'linear' | 'notion' | 'atlassian' | 'asana'

export interface ProbeCall {
  tool: string
  args: Record<string, unknown>
}

export interface ConnectorVendor {
  id: VendorId
  label: string
  /** The hosted MCP server (Streamable HTTP), as the vendor documents it. */
  serverUrl: string
  /**
   * Scope to request, overriding the SDK's default of every scope the resource
   * advertises. Linear advertises `read write`; its docs say a `read`-only
   * token cannot reach write APIs, so asking for less is the read-only
   * guarantee at the token level rather than only at tool-curation time.
   */
  scope?: string
  /**
   * The read-only call the probe makes after `tools/list`, tried in order —
   * the first name the server actually lists wins. Empty for the stretch
   * vendors: their result is recorded from discovery through `tools/list`,
   * and the page's picker can still call one of their read-only tools.
   */
  probeCalls: ProbeCall[]
  stretch?: boolean
}

export const CONNECTOR_VENDORS: readonly ConnectorVendor[] = [
  {
    id: 'linear',
    label: 'Linear',
    serverUrl: 'https://mcp.linear.app/mcp',
    scope: 'read',
    probeCalls: [{ tool: 'list_issues', args: { limit: 5 } }],
  },
  {
    id: 'notion',
    label: 'Notion',
    serverUrl: 'https://mcp.notion.com/mcp',
    probeCalls: [
      { tool: 'notion-search', args: { query: 'meeting' } },
      { tool: 'search', args: { query: 'meeting' } },
    ],
  },
  {
    id: 'atlassian',
    label: 'Atlassian',
    serverUrl: 'https://mcp.atlassian.com/v1/mcp',
    probeCalls: [],
    stretch: true,
  },
  {
    id: 'asana',
    label: 'Asana',
    serverUrl: 'https://mcp.asana.com/v2/mcp',
    probeCalls: [],
    stretch: true,
  },
]

export function vendorById(id: string): ConnectorVendor | undefined {
  return CONNECTOR_VENDORS.find((v) => v.id === id)
}
