// A made-up plugin for the pictures of the guides: a page with a dot, and a value for each thread.
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15v5s3-.5 4-2c1-1.500 0-5 0-5"/><path d="M4.500 16.500c-1.500 1.300-2 5-2 5s3.700-.500 5-2c.700-.800.700-2.100-.100-2.900a2.200 2.200 0 0 0-2.900-.100z"/><path d="M9 12a22 22 0 0 1 2-4A12.900 12.900 0 0 1 22 2c0 2.700-.800 7.500-6 11a22.400 22.400 0 0 1-4 2z"/><path d="M9 12H4s.500-3 2-4c1.600-1.100 5 0 5 0"/></svg>';
const RELEASES = ["Winter release", "Spring release"];

export default {
  pluginId: "northwind.releases",
  contractVersion: "1.4",
  contributions: [
    {
      point: "sidebar-page",
      id: "plan",
      title: "Releases",
      icon,
      observeDot({ setDot }) {
        setDot(true, "2 releases need a date");
      },
      mount({ element, host }) {
        element.append(...RELEASES.map((label) => host.parts.row({ icon, label, value: "No date yet" })));
      },
    },
    {
      point: "thread-field",
      id: "release",
      title: "Release",
      icon,
      singular: "release",
      plural: "releases",
      valueType: "choice",
      choices: [...RELEASES.map((label, index) => ({ value: `r${index}`, label })), { value: "none", label: "Unplanned" }],
      capabilities: ["display", "group", "filter"],
      observe({ threads, sink }) {
        // Each thread gets the next release when it comes, and keeps it.
        const known = new Map();
        const valueOf = ({ threadId }) => known.get(threadId) ?? known.set(threadId, ["r1", "none", "r0"][known.size % 3]).get(threadId);
        const set = (listed) => sink.set(listed.map((thread) => ({ thread, value: valueOf(thread) })));
        set(threads);
        return { update: set };
      },
    },
  ],
};
