const destination = new URL(window.location.href)
if (destination.pathname.startsWith('/ticket-system')) {
  destination.pathname = '/ticket-system/tickets'
} else {
  destination.pathname = '/tickets'
}

window.location.replace(destination.toString())
