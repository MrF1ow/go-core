package webhook

import (
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"syscall"
)

// cgnat is the shared address space (RFC 6598), which netip does not treat as private.
var cgnat = netip.MustParsePrefix("100.64.0.0/10")

// legacyNumericHost matches hosts made only of decimal, octal or hex numbers separated by dots.
// A real hostname always ends in a non-numeric label.
var legacyNumericHost = regexp.MustCompile(`^((0[xX][0-9a-fA-F]*|[0-9]+)\.)*(0[xX][0-9a-fA-F]*|[0-9]+)$`)

// isPublicIP reports whether ip is a globally routable unicast address.
func isPublicIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && !cgnat.Contains(ip)
}

// errBlockedDestination is what a refused connection reports. It names no address, because
// deliver stores the error where the tenant can read it and the address would show them
// what a hostname resolves to inside the network.
var errBlockedDestination = errors.New("webhook delivery: destination is not a public address")

// deliveryErrorMessage is the text stored on a failed delivery, which the tenant can read.
// A refused destination is reported without the address or redirect target the transport
// error carries.
func deliveryErrorMessage(err error) string {
	if errors.Is(err, errBlockedDestination) {
		return "delivery blocked: destination is not a public address"
	}
	return fmt.Sprintf("delivery error: %v", err)
}

// isOwnAddress reports whether ip is assigned to one of this host's interfaces. A global
// address of our own is reached over loopback and can skip the host firewall, so it is not
// a valid destination either. If the interfaces cannot be listed it fails closed.
func isOwnAddress(ip netip.Addr) bool {
	ip = ip.WithZone("")
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		log.Printf("[webhook] listing interface addresses failed, refusing delivery: %v", err)
		return true
	}
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		if own, ok := netip.AddrFromSlice(ipNet.IP); ok && own.Unmap() == ip.Unmap() {
			return true
		}
	}
	return false
}

// validateEndpointURL accepts only https URLs with a host that is not localhost
// and not a loopback, private, link-local or otherwise non-public IP literal.
// Hostnames that resolve to such addresses are refused at delivery time by deliveryClient.
func validateEndpointURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return errors.New("webhook URL is not a valid URL")
	}
	if u.Scheme != "https" {
		return errors.New("webhook URL must use https")
	}
	if u.User != nil {
		return errors.New("webhook URL must not contain credentials")
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "" {
		return errors.New("webhook URL must include a host")
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return errors.New("webhook URL must not point to localhost")
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Zone() != "" {
			// Linux ignores the scope id on a global address, so a zone only serves to dodge checks.
			return errors.New("webhook URL must not contain an IPv6 zone")
		}
		if !isPublicIP(ip) {
			return errors.New("webhook URL must not point to a loopback, private or link-local address")
		}
	} else if legacyNumericHost.MatchString(host) {
		// 2130706433, 0x7f.1, 0177.0.0.1 and 127.1 are not canonical IP literals but the
		// system resolver reads them as IPv4 addresses (here 127.0.0.1).
		return errors.New("webhook URL must use a hostname or a canonical IP address")
	}
	return nil
}

// deliveryClient refuses to connect to non-public addresses, whatever the hostname
// resolved to (DNS rebinding) and for every redirect hop.
var deliveryClient = &http.Client{
	Transport: &http.Transport{
		DialContext: (&net.Dialer{
			Control: func(_, address string, _ syscall.RawConn) error {
				ap, err := netip.ParseAddrPort(address)
				if err != nil {
					log.Printf("[webhook] refusing delivery to unparsable address %q: %v", address, err)
					return errBlockedDestination
				}
				addr := ap.Addr().WithZone("")
				if ap.Addr().Zone() != "" || !isPublicIP(addr) || isOwnAddress(addr) {
					log.Printf("[webhook] refusing delivery to non-public address %s", ap.Addr())
					return errBlockedDestination
				}
				return nil
			},
		}).DialContext,
		TLSHandshakeTimeout: deliveryTimeout,
	},
}
