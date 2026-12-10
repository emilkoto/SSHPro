import type { Section } from "../types";

// Cuenta, clave de recuperación, teams, miembros y administración del servidor.
export const account = {
  // Roles y estado de sincronización
  "role.admin": "Administrador",
  "role.member": "Miembro",
  "role.readonly": "Solo lectura",
  "sync.local": "Local",
  "sync.syncing": "Sincronizando…",
  "sync.synced": "Sincronizado",
  "sync.offline": "Sin conexión",
  "sync.error": "Error de sincronización",
  "sync.offlinePending": {
    one: "Sin conexión ({count} pendiente)",
    other: "Sin conexión ({count} pendientes)",
  },
  "time.justNow": "hace un momento",

  // Cuenta con sesión
  "account.sessionExpired":
    "La sesión ha caducado. Escribe tu contraseña para volver a sincronizar; tus datos siguen en este equipo.",
  "account.reentering": "Entrando…",
  "account.reenter": "Entrar de nuevo",
  "account.serverAdminTag": "administrador del servidor",
  "account.thisDevice": "Este equipo",
  "account.yourFingerprint": "Huella de tu clave",
  "account.fingerprintHint":
    "Tus compañeros de team ven esta misma huella junto a tu correo: comparadla por otro canal para comprobar que nadie se hace pasar por ti.",
  "account.syncHeading": "Sincronización",
  "account.syncNow": "Sincronizar ahora",
  "account.pendingChanges": "Cambios pendientes",
  "account.pendingCount": "{count} sin subir",
  "account.conflicts": "Conflictos",
  "account.conflictsDiscarded": {
    one: "{count} versión local descartada",
    other: "{count} versiones locales descartadas",
  },
  "account.lastSync": "Última sincronización",
  "account.notYet": "Todavía no",
  "account.adminHint": "Da de alta usuarios con una contraseña temporal y asígnalos a tus teams.",
  "account.usersAndTeams": "Usuarios y teams…",
  "account.notSignedOut": "No se ha cerrado la sesión.",
  "account.loseChanges": {
    one: "Si la cierras ahora, el cambio sin sincronizar se perderá para siempre: no hay copia en el servidor ni en ningún otro equipo.",
    other:
      "Si la cierras ahora, los {count} cambios sin sincronizar se perderán para siempre: no hay copia en el servidor ni en ningún otro equipo.",
  },
  "account.signOutAndLose": "Cerrar sesión y perder los cambios",
  "account.signOutHint":
    "Al cerrar sesión se borran de este equipo los datos de la cuenta; siguen en el servidor y vuelven al iniciar sesión.",

  // Cuenta sin sesión
  "account.invalidEmail": "Escribe un correo válido.",
  "account.passwordTooShort": "La contraseña debe tener al menos {min} caracteres.",
  "account.passwordsMismatch": "Las contraseñas no coinciden.",
  "account.bootstrapCodeRequired": "Escribe el código de arranque del servidor.",
  "account.addServerFirst": "Añade antes un servidor",
  "account.creatingAdmin": "Creando administrador…",
  "account.signingIn": "Iniciando sesión…",
  "account.createFirstAdmin": "Crear primer administrador",
  "account.intro":
    "Sin cuenta, todo se queda en este equipo. Con una cuenta, tus hosts y claves se cifran y se sincronizan con tus otros equipos y con tus teams.",
  "account.tabRegister": "Configurar servidor nuevo",
  "account.registerWarningLead": "Solo para estrenar un servidor.",
  "account.registerWarningBody":
    "Aquí se crea su primer administrador, con el código de arranque. Si tu servidor ya funciona, la cuenta te la da tu administrador: usa «Iniciar sesión».",
  "account.loginHint":
    "La cuenta te la da el administrador de tu servidor, con una contraseña temporal que cambiarás la primera vez que entres.",
  "account.minChars": "— mínimo {min} caracteres",
  "account.repeatPassword": "Repetir contraseña",
  "account.bootstrapCode": "Código de arranque del servidor",
  "account.bootstrapCodeHint": "— lo muestra el servidor al instalarlo",
  "account.localDataRegister": "Lo que tienes ahora en este equipo se sube tal cual a tu team personal.",
  "account.localDataLogin": "Lo que tienes ahora en este equipo pasa al team personal de la cuenta.",
  "account.tempPassword": "Contraseña temporal",

  // Clave de recuperación
  "recovery.introCreated": "Tu cuenta está creada.",
  "recovery.title": "Guarda tu clave de recuperación",
  "recovery.body": "{intro} Esta clave es la {onlyWay} si olvidas la contraseña. Solo se muestra esta vez.",
  "recovery.onlyWay": "única forma de recuperar la cuenta",
  "recovery.label": "Clave de recuperación",
  "recovery.warning":
    "Nadie puede devolverte tus datos si olvidas la contraseña, ni siquiera el administrador del servidor: van cifrados con ella. Sin la contraseña y sin esta clave, se pierden.",
  "recovery.saved": "La he guardado en un lugar seguro",

  // Primer acceso con contraseña temporal
  "forcePassword.currentRequired": "Escribe la contraseña temporal que te dio el administrador.",
  "forcePassword.mustDiffer": "Debe ser distinta de la contraseña temporal.",
  "forcePassword.introChanged": "Tu contraseña está cambiada.",
  "forcePassword.title": "Elige tu contraseña",
  "forcePassword.changing": "Cambiando contraseña…",
  "forcePassword.change": "Cambiar contraseña",
  "forcePassword.body":
    "El administrador creó tu cuenta con una contraseña temporal. Antes de seguir tienes que elegir una que solo conozcas tú: tus datos se cifran con ella.",
  "forcePassword.bodyEmail":
    "El administrador creó tu cuenta ({email}) con una contraseña temporal. Antes de seguir tienes que elegir una que solo conozcas tú: tus datos se cifran con ella.",
  "forcePassword.newPassword": "Contraseña nueva",
  "forcePassword.repeatNew": "Repetir contraseña nueva",
  "forcePassword.hint":
    "Hasta que la cambies no se sincroniza nada. Si no eres tú quien debe usar esta cuenta, cierra la sesión.",

  // Teams
  "teams.personal": "Team personal",
  "teams.openAccount": "Abrir cuenta…",
  "teams.nameRequired": "El nombre es obligatorio.",
  "teams.new": "Nuevo team",
  "teams.creating": "Creando…",
  "teams.create": "Crear team",
  "teams.createIntro": "Un team comparte sus hosts, categorías y claves con los miembros que añadas.",
  "teams.namePlaceholder": "Infraestructura",
  "teams.createNeedsAccount":
    "Para crear un team hace falta una cuenta: los teams viven en el servidor y se comparten con otras personas. Ahora mismo todo se guarda solo en este equipo.",
  "teams.manageTitle": "Team {name}",
  "teams.personalInfo":
    "Tu team personal: solo tú ves lo que guardas en él. No se puede renombrar ni compartir.",
  "teams.yourRole": "Tu rol en este team: {role}.",
  "teams.readonlyInfo": "Puedes conectarte a sus hosts, pero no modificarlos.",
  "teams.manageNeedsAccount":
    "Sin cuenta, este team vive solo en este equipo. Inicia sesión para sincronizarlo y para crear teams compartidos.",
  "teams.deleteHeading": "Eliminar team",
  "teams.deleteHint": "Borra el team con todos sus hosts, categorías y claves, para todos sus miembros.",
  "teams.deleteButton": "Eliminar team…",
  "teams.cannotUndo": "Esto no se puede deshacer.",
  "teams.deleteWarning":
    "Se eliminan el team «{name}» y todos sus hosts, categorías y claves, en el servidor y en los equipos de todos sus miembros.",
  "teams.confirmName": "Para confirmar, escribe el nombre del team: {name}",
  "teams.deleting": "Eliminando team…",
  "teams.deleteForever": "Eliminar el team para siempre",

  // Miembros de un team
  "members.heading": "Miembros",
  "members.loadError": "No se pudieron cargar los miembros: {error}",
  "members.loading": "Cargando miembros…",
  "members.you": "(tú)",
  "members.fingerprintTitle": "Huella de su clave pública",
  "members.roleOf": "Rol de {email}",
  "members.changeRole": "Cambiar rol",
  "members.removeFromTeam": "Quitar del team",
  "members.changingRole": "Cambiando rol…",
  "members.since": "desde el {date}",
  "members.removingBusy":
    "Quitando a {email} y rotando la clave del team… Puede tardar un momento: no cierres la app.",
  "members.removeConfirm":
    "¿Quitar a {email}? Dejará de ver este team. Para que no pueda leer lo que se guarde después, se rota la clave del team y se vuelven a cifrar sus hosts y claves: puede tardar un momento.",
  "members.removing": "Quitando…",
  "members.fingerprintHint":
    "Antes de fiarte de un miembro nuevo, compara su huella con la que él ve en su diálogo de cuenta.",
  "members.emailPlaceholder": "persona@ejemplo.net",
  "members.newEmailLabel": "Correo del nuevo miembro",
  "members.role": "Rol",
  "members.adding": "Añadiendo…",
  "members.adminsOnly": "Solo los administradores del team pueden añadir o quitar miembros y cambiar roles.",

  // Administración del servidor
  "admin.title": "Administración del servidor",
  "admin.tabsLabel": "Administración",
  "admin.users": "Usuarios",
  "admin.newUser": "Nuevo usuario",
  "admin.usersLoadError": "No se pudieron cargar los usuarios: {error}",
  "admin.usersLoading": "Cargando usuarios…",
  "admin.disable.title": "Desactivar usuario",
  "admin.disable.confirm": "Desactivar",
  "admin.disable.busy": "Desactivando…",
  "admin.disable.body":
    "{email} no podrá iniciar sesión ni sincronizar hasta que lo reactives. Sus datos y sus teams se conservan.",
  "admin.enable.title": "Reactivar usuario",
  "admin.enable.confirm": "Reactivar",
  "admin.enable.busy": "Reactivando…",
  "admin.enable.body": "{email} podrá volver a iniciar sesión y sincronizar con su contraseña de siempre.",
  "admin.grantAdmin.title": "Hacer administrador",
  "admin.grantAdmin.confirm": "Hacer administrador",
  "admin.grantAdmin.body":
    "{email} podrá crear, desactivar y restablecer usuarios de este servidor, y nombrar a otros administradores.",
  "admin.revokeAdmin.title": "Quitar administrador",
  "admin.revokeAdmin.confirm": "Quitar administrador",
  "admin.revokeAdmin.body":
    "{email} dejará de poder gestionar los usuarios de este servidor. Sus teams y sus datos no cambian.",
  "admin.menu.disable": "Desactivar…",
  "admin.menu.revokeAdmin": "Quitar administrador…",
  "admin.menu.grantAdmin": "Hacer administrador…",
  "admin.menu.reset": "Restablecer contraseña…",
  "admin.col.details": "Detalles",
  "admin.col.user": "Usuario",
  "admin.col.status": "Estado",
  "admin.col.created": "Alta",
  "admin.detailsOf": "Detalles de {email}",
  "admin.fingerprintTitle": "Huella de su clave",
  "admin.fingerprintLabel": "Huella de su clave:",
  "admin.fingerprintHint":
    "Debe coincidir con la que esa persona ve en su diálogo de cuenta. Cambia cuando elige contraseña o se le restablece.",
  "admin.tag.admin": "administrador",
  "admin.tag.disabled": "desactivado",
  "admin.tag.active": "activo",
  "admin.tag.pending": "pendiente de primer acceso",
  "admin.tag.pendingTitle": "Aún no ha entrado con su contraseña temporal",
  "admin.otherTeamsTitle": "Teams a los que pertenece y que tú no ves",
  "admin.otherTeams": { one: "otro team", other: "otros teams · {count}" },
  "admin.actionsFor": "Acciones para {email}",
  "admin.selfActions": "No puedes aplicar estas acciones a tu propia cuenta",
  "admin.noUsers": "Todavía no hay usuarios.",
  "admin.noSharedTeams":
    "Todavía no perteneces a ningún team compartido. Crea uno para repartir hosts y claves entre varias personas.",
  "admin.yourRole": "Tu rol: {role}",
  "admin.countingMembers": "contando miembros…",
  "admin.memberCount": { one: "{count} miembro", other: "{count} miembros" },
  "admin.countError": "no se pudieron contar los miembros",
  "admin.manage": "Gestionar…",
  "admin.viewMembers": "Ver miembros…",
  "admin.sharedOnly": "Solo aparecen los teams compartidos a los que perteneces.",

  // Alta y restablecimiento de usuarios
  "admin.generate": "Generar",
  "admin.copied": "Copiada",
  "admin.copyFailed": "No se pudo copiar: el texto queda seleccionado, cópialo a mano.",
  "admin.noAdminTeams":
    "No administras ningún team compartido. Puedes crear uno en la pestaña «Teams» y añadir después a esta persona desde la gestión del team.",
  "admin.roleIn": "Rol en {team}",
  "admin.tempPasswordTooShort": "La contraseña temporal debe tener al menos {min} caracteres.",
  "admin.creatingUser": "Creando usuario…",
  "admin.createUser": "Crear usuario",
  "admin.createIntro":
    "La persona entra con este correo y la contraseña temporal, y la app le obliga a elegir la suya en el primer acceso.",
  "admin.serverAdminCheck": "Administrador del servidor",
  "admin.serverAdminCheckHint": "— podrá crear y gestionar usuarios",
  "admin.reset.title": "Restablecer contraseña",
  "admin.reset.busy": "Restableciendo…",
  "admin.reset.confirm": "Restablecer y borrar sus datos personales",
  "admin.reset.loses": "{email} PIERDE todos sus hosts y claves personales, para siempre.",
  "admin.reset.body":
    "Su team personal va cifrado con su contraseña: al restablecerla no se puede recuperar. Además {leaves}. No se puede deshacer.",
  "admin.reset.bodyOthers": {
    one: "Su team personal va cifrado con su contraseña: al restablecerla no se puede recuperar. Además {leaves}, incluidos otro team que tú no administras y que no podrás devolverle. No se puede deshacer.",
    other:
      "Su team personal va cifrado con su contraseña: al restablecerla no se puede recuperar. Además {leaves}, incluidos otros {count} teams que tú no administras y que no podrás devolverle. No se puede deshacer.",
  },
  "admin.reset.leaves": "sale de todos los teams que no marques abajo",
  "admin.reset.teamsKept": "Teams que conserva",
  "admin.reset.readingRoles": "— leyendo sus roles actuales…",
  "admin.reset.partial": "No se pudo leer su rol actual en algún team: revisa los roles antes de continuar.",
  "admin.handover.titleReset": "Contraseña restablecida",
  "admin.handover.titleCreated": "Usuario creado",
  "admin.handover.done": "Hecho, ya la he entregado",
  "admin.handover.intro":
    "Entrega estos datos a la persona por un canal seguro. Al entrar, la app le pedirá que elija su propia contraseña.",
  "admin.handover.warningLead": "La contraseña temporal no se volverá a mostrar.",
  "admin.handover.warningBody": "Si se pierde antes del primer acceso, tendrás que restablecerla.",
} as const satisfies Section;
