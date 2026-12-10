import '@fontsource-variable/inter'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import './styles/tokens.css'
import './styles/base.css'
import './styles/frame.css'
import './styles/layout.css'
import './styles/conversation.css'
import './styles/surfaces.css'
import './styles/present.css'
import './styles/action.css'
import { createRoot } from 'react-dom/client'
import { App } from './App'

const container = document.getElementById('root')
if (container === null) throw new Error('#root is missing')

createRoot(container).render(<App />)
