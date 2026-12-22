import { describe, it, expect } from "vitest";
import { command, parseTable, unwrap, toCsv, onlyDifferences } from "./tables";

// Recorded from RouterOS 7.24.4 in a 100-column window (rows are cut at the edge).
const ROS_ROUTES = [
  "DAd dst-address=0.0.0.0/0 routing-table=main gateway=10.0.2.2 immediate-gw=10.0.2.2%ether1 distance=1",
  " scope=30 target-scope=10 vrf-interface=ether1",
  "DAo dst-address=10.66.2.0/24 routing-table=main gateway=10.55.0.2%ether2 immediate-gw=10.55.0.2%ether",
  "2 distance=110 scope=20 target-scope=10",
  "",
].join("\n");
const ROS_IF = "0 R name=ether1 type=ether mtu=1500\n1 X name=ether 5 type=ether mtu=1500\n2   name=wg1 type=wg\n";

describe("RouterOS tables", () => {
  it("joins rows the terminal cut in two", () => {
    expect(unwrap(ROS_ROUTES, 101).filter(Boolean)).toHaveLength(2);
    expect(parseTable("mikrotik", "routes", ROS_ROUTES, 101)).toEqual([
      { prefix: "0.0.0.0/0", via: "10.0.2.2", source: "static/dhcp", table: "main" },
      { prefix: "10.66.2.0/24", via: "10.55.0.2%ether2", source: "ospf", table: "main" },
    ]);
  });
  it("reads rows sent whole, which is what an xterm gets", () => {
    const t = [
      "\r0 R name=ether1 default-name=ether1 type=ether mtu=1500 actual-mtu=1500 vrf=main mac-address=52:54:00:A4:11:00 last-link-up-time=2026-12-22 14:39:14 link-downs=0\r",
      "1 R name=ether2 default-name=ether2 type=ether mtu=1500 actual-mtu=1500 vrf=main mac-address=52:54:00:A4:11:01 last-link-up-time=2026-12-22 15:01:53 link-downs=1\r",
      "2   name=lo1 type=bridge mtu=auto actual-mtu=1500 l2mtu=65535 vrf=main mac-address=AE:74:CE:C2:92:57 last-link-up-time=2026-12-22 14:39:39 link-downs=0\r",
      "\r",
    ].join("\n");
    expect(parseTable("mikrotik", "interfaces", t, 100).map((r) => r.interface + " " + r.state)).toEqual(["ether1 up", "ether2 up", "lo1 down"]);
  });
  it("doesn't swallow the row after one that is exactly as wide as the window", () => {
    const row = "0 R name=ether1 type=ether";
    expect(parseTable("mikrotik", "interfaces", `${row}\n1 R name=ether2 type=ether\n`, row.length)).toHaveLength(2);
    const route = "DAc dst-address=10.0.0.0/24 gateway=ether1";
    expect(parseTable("mikrotik", "routes", `${route}\nDAo dst-address=10.1.0.0/24 gateway=ether2\n`, route.length)).toHaveLength(2);
  });
  it("reads flags, and values with spaces in them", () => {
    expect(parseTable("mikrotik", "interfaces", ROS_IF, 100)).toEqual([
      { interface: "ether1", state: "up" },
      { interface: "ether 5", state: "disabled" },
      { interface: "wg1", state: "down" },
    ]);
  });
  it("reads OSPF neighbours", () => {
    const t = "0 D instance=o area=bb interface=ether2 address=10.55.0.2 priority=128 router-id=10.66.2.1 dr=10.55.0.2 bdr=10.55.0.1 state=Full state-changes=6 adjacency=1m timeout=8s\n";
    expect(parseTable("mikrotik", "ospf", t, 300)).toEqual([{ neighbour: "10.66.2.1", address: "10.55.0.2", interface: "ether2", state: "Full" }]);
  });
  it("leaves out routes that are not in use", () => {
    expect(parseTable("mikrotik", "routes", "0 Is dst-address=10.1.0.0/16 routing-table=main gateway=10.9.9.9\n", 200)).toEqual([]);
  });
});

describe("Cisco IOS tables", () => {
  it("reads interfaces, including administratively down", () => {
    const t = [
      "Interface              IP-Address      OK? Method Status                Protocol",
      "GigabitEthernet0/0     203.0.113.2     YES NVRAM  up                    up",
      "GigabitEthernet0/2     unassigned      YES NVRAM  administratively down down",
      "Vlan10                 10.0.10.1       YES manual up                    down",
    ].join("\n");
    expect(parseTable("cisco", "interfaces", t, 80)).toEqual([
      { interface: "GigabitEthernet0/0", address: "203.0.113.2", state: "up" },
      { interface: "GigabitEthernet0/2", address: "", state: "disabled" },
      { interface: "Vlan10", address: "10.0.10.1", state: "down" },
    ]);
  });
  it("reads routes, with the mask from the subnetted header", () => {
    const t = [
      "Gateway of last resort is 203.0.113.1 to network 0.0.0.0",
      "S*    0.0.0.0/0 [1/0] via 203.0.113.1",
      "      10.0.0.0/8 is variably subnetted, 2 subnets, 2 masks",
      "C        10.0.0.0/24 is directly connected, GigabitEthernet0/1",
      "O IA     10.9.0.0/16 [110/2] via 10.0.0.2, 00:01:02, GigabitEthernet0/1",
      "                    [110/2] via 10.0.0.3, 00:01:02, GigabitEthernet0/2",
      "     172.16.0.0/24 is subnetted, 1 subnets",
      "O       172.16.5.0 [110/2] via 10.0.0.2, 00:01:02, GigabitEthernet0/1",
    ].join("\n");
    expect(parseTable("cisco", "routes", t, 80)).toEqual([
      { prefix: "0.0.0.0/0", via: "203.0.113.1", source: "S*" },
      { prefix: "10.0.0.0/24", via: "GigabitEthernet0/1", source: "C" },
      { prefix: "10.9.0.0/16", via: "10.0.0.2", source: "O IA" },
      { prefix: "172.16.5.0/24", via: "10.0.0.2", source: "O" },
    ]);
  });
  it("reads OSPF, BGP and ARP", () => {
    expect(parseTable("cisco", "ospf", "10.255.0.2        1   FULL/DR         00:00:36    10.0.0.2        GigabitEthernet0/1", 80)).toEqual([
      { neighbour: "10.255.0.2", address: "10.0.0.2", interface: "GigabitEthernet0/1", state: "FULL" },
    ]);
    const bgp = [
      "Neighbor        V           AS MsgRcvd MsgSent   TblVer  InQ OutQ Up/Down  State/PfxRcd",
      "192.0.2.1       4        65001     100     101        5    0    0 01:02:03       12",
      "192.0.2.5       4        65002       0       0        1    0    0 never    Idle (Admin)",
    ].join("\n");
    expect(parseTable("cisco", "bgp", bgp, 80)).toEqual([
      { neighbour: "192.0.2.1", as: "65001", state: "Established", prefixes: "12" },
      { neighbour: "192.0.2.5", as: "65002", state: "Idle (Admin)", prefixes: "" },
    ]);
    expect(parseTable("cisco", "arp", "Internet  10.0.0.2                3   0011.2233.4455  ARPA   GigabitEthernet0/1", 80)).toEqual([
      { address: "10.0.0.2", mac: "0011.2233.4455", interface: "GigabitEthernet0/1" },
    ]);
  });
});

describe("Junos tables", () => {
  it("reads interfaces, OSPF and BGP", () => {
    const t = "Interface               Admin Link Proto    Local                 Remote\nge-0/0/0                up    up\nge-0/0/0.0              up    down inet     10.0.0.1/24\n                                   inet6    fe80::1/64\nge-0/0/1                down  down\n";
    expect(parseTable("junos", "interfaces", t, 80)).toEqual([
      { interface: "ge-0/0/0", address: "", state: "up" },
      { interface: "ge-0/0/0.0", address: "10.0.0.1/24", state: "down" },
      { interface: "ge-0/0/1", address: "", state: "disabled" },
    ]);
    expect(parseTable("junos", "ospf", "Address          Interface              State           ID               Pri  Dead\n10.0.0.2         ge-0/0/0.0             Full            10.255.0.2       128    35\n", 80)).toEqual([
      { neighbour: "10.255.0.2", address: "10.0.0.2", interface: "ge-0/0/0.0", state: "Full" },
    ]);
    expect(parseTable("junos", "bgp", "192.0.2.1             65001        100        101       0       0     1:02:03 Establ\n192.0.2.5             65002          0          0       0       0        5:00 Active\n", 80)).toEqual([
      { neighbour: "192.0.2.1", as: "65001", state: "Established" },
      { neighbour: "192.0.2.5", as: "65002", state: "Active" },
    ]);
  });
});

describe("commands", () => {
  it("run from config mode too, which is where a change is made", () => {
    expect(command("cisco", "ospf")).toBe("show ip ospf neighbor");
    expect(command("cisco-config", "ospf")).toBe("do show ip ospf neighbor");
    expect(command("junos-config", "ospf")).toMatch(/^run show ospf neighbor/);
    expect(command("linux", "ospf")).toBeNull();
  });
});

describe("export and comparison", () => {
  it("a device can't smuggle a spreadsheet formula into the CSV", () => {
    expect(toCsv(["a", "b"], [{ a: "=HYPERLINK(1)", b: 'x,"y"' }, { a: "-1", b: "\tz" }])).toBe("a,b\n'=HYPERLINK(1),\"x,\"\"y\"\"\"\n'-1,'\tz\n");
  });
  it("keeps only rows that aren't the same on every device", () => {
    const rows = [
      { device: "a", interface: "e1", state: "up" },
      { device: "b", interface: "e1", state: "up" },
      { device: "a", interface: "e2", state: "up" },
      { device: "b", interface: "e2", state: "down" },
      { device: "b", interface: "e3", state: "up" },
    ];
    expect(onlyDifferences(rows, 2).map((r) => r.device + r.interface)).toEqual(["ae2", "be2", "be3"]);
  });
});
