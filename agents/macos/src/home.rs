//! "Am I on the home network?" decided only from addresses the OS already
//! knows. No Wi-Fi name (macOS ties that to Location Services), no probing.
use anyhow::{Result, bail};
use std::net::Ipv4Addr;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cidr {
    network: u32,
    mask: u32,
}
impl Cidr {
    pub fn parse(text: &str) -> Result<Self> {
        let Some((address, bits)) = text.split_once('/') else {
            bail!("expected address/prefix");
        };
        let address: Ipv4Addr = address.parse()?;
        let bits: u32 = bits.parse()?;
        if !(8..=32).contains(&bits) {
            bail!("prefix must be 8–32");
        }
        let mask = u32::MAX.checked_shl(32 - bits).unwrap_or(0);
        Ok(Self {
            network: u32::from(address) & mask,
            mask,
        })
    }
    pub fn contains(&self, address: Ipv4Addr) -> bool {
        u32::from(address) & self.mask == self.network
    }
}
/// What the network layer currently looks like, as far as the agent can tell.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Network {
    /// IPv4 addresses of the primary interface.
    pub addresses: Vec<Ipv4Addr>,
    pub gateway: Option<Ipv4Addr>,
}
#[derive(Clone, Debug)]
pub struct HomeRule {
    subnets: Vec<Cidr>,
    gateways: Vec<Ipv4Addr>,
}
impl HomeRule {
    pub fn new(subnets: &[String], gateways: &[Ipv4Addr]) -> Result<Option<Self>> {
        if subnets.is_empty() {
            return Ok(None);
        }
        Ok(Some(Self {
            subnets: subnets
                .iter()
                .map(|s| Cidr::parse(s))
                .collect::<Result<_>>()?,
            gateways: gateways.to_vec(),
        }))
    }
    /// `Some(true)` on the home network, `Some(false)` elsewhere or offline.
    pub fn at_home(&self, network: &Network) -> bool {
        let in_subnet = network
            .addresses
            .iter()
            .any(|a| self.subnets.iter().any(|s| s.contains(*a)));
        if !in_subnet {
            return false;
        }
        self.gateways.is_empty() || network.gateway.is_some_and(|g| self.gateways.contains(&g))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn ip(s: &str) -> Ipv4Addr {
        s.parse().unwrap()
    }
    #[test]
    fn cidr_membership() {
        let c = Cidr::parse("192.168.10.0/24").unwrap();
        assert!(c.contains(ip("192.168.10.182")));
        assert!(!c.contains(ip("192.168.11.5")));
        assert!(Cidr::parse("10.0.0.0/8").unwrap().contains(ip("10.9.9.9")));
        assert!(Cidr::parse("1.2.3.4/32").unwrap().contains(ip("1.2.3.4")));
        assert!(Cidr::parse("1.2.3.4/33").is_err());
        assert!(Cidr::parse("1.2.3.4").is_err());
        assert!(Cidr::parse("1.2.3.4/0").is_err());
    }
    #[test]
    fn subnet_and_optional_gateway() {
        let rule = HomeRule::new(&["192.168.10.0/24".into()], &[ip("192.168.10.1")])
            .unwrap()
            .unwrap();
        let home = Network {
            addresses: vec![ip("192.168.10.182")],
            gateway: Some(ip("192.168.10.1")),
        };
        assert!(rule.at_home(&home));
        // Same subnet range on somebody else's router is not home.
        let other = Network {
            addresses: vec![ip("192.168.10.50")],
            gateway: Some(ip("192.168.10.254")),
        };
        assert!(!rule.at_home(&other));
        assert!(!rule.at_home(&Network::default()));
        let no_gateway_rule = HomeRule::new(&["192.168.10.0/24".into()], &[])
            .unwrap()
            .unwrap();
        assert!(no_gateway_rule.at_home(&other));
        assert!(HomeRule::new(&[], &[]).unwrap().is_none());
    }
}
