export const THEME_KEY = "zs-theme";
/** Inlined in <head> before paint to prevent light flash when dark/system is saved. */
export const THEME_SCRIPT =
  `(function(){try{var t=localStorage.getItem(${JSON.stringify(THEME_KEY)});`
  + `if(t==="dark"||t==="system")document.documentElement.dataset.theme=t}catch(e){}})()`;
