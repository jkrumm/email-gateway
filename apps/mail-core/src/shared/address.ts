// For imapflow's envelope addresses and postal-mime's parsed ones alike: drop an address
// with no address field entirely rather than keep an empty-string placeholder.
export function addressList(addresses: { address?: string | null }[] | undefined): string[] {
  return (addresses ?? [])
    .map((address) => address.address)
    .filter((address): address is string => Boolean(address))
}
