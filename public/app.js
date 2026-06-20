const destination = new URL('/tickets', window.location.origin)
destination.search = window.location.search
destination.hash = window.location.hash

window.location.replace(destination.toString())
