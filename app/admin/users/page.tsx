"use client"

import { useState, useEffect } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import {
  Search,
  MoreHorizontal,
  Eye,
  Ban,
  CheckCircle,
  Shield,
  UserX,
  Filter,
  Download,
  RefreshCw,
  UserPlus,
  Trash2,
} from "lucide-react"
import {
  DELETION_REASON_CODES,
  DELETION_REASON_LABELS,
  canInitiateProfileDeletion,
  USER_REQUEST_CHANNELS,
  USER_REQUEST_CHANNEL_LABELS,
  buildDeletionRequestBody,
} from "@/lib/admin/profile-deletion"
import {
  ADMIN_ROLE_LABELS,
  type AdminRole,
  isAdminRole,
  isSuperAdmin,
} from "@/lib/auth/admin-permissions"
import { PiiValue } from "@/components/admin/pii-value"

interface User {
  id: string
  full_name: string
  email: string
  phone?: string
  user_type: string
  country?: string
  city?: string
  is_verified: boolean
  is_suspended: boolean
  suspended_reason?: string
  deleted_at?: string | null
  moderation_flag?: string | null
  deletion_reason?: string | null
  rating?: number
  total_reviews?: number
  created_at: string
  avatar_url?: string
  admin_role?: AdminRole | null
}

export default function AdminUsersPage() {
  const [users, setUsers] = useState<User[]>([])
  const [loading, setLoading] = useState(true)
  const [searchQuery, setSearchQuery] = useState("")
  const [filterType, setFilterType] = useState<string>("all")
  const [filterStatus, setFilterStatus] = useState<string>("all")
  const [selectedUser, setSelectedUser] = useState<User | null>(null)
  const [suspendDialogOpen, setSuspendDialogOpen] = useState(false)
  const [suspendReason, setSuspendReason] = useState("")
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [deleteReason, setDeleteReason] = useState("")
  const [traceChannel, setTraceChannel] = useState("")
  const [traceReceivedAt, setTraceReceivedAt] = useState("")
  const [traceRef, setTraceRef] = useState("")
  const [deleteMode, setDeleteMode] = useState<"soft_delete" | "request_hard_delete" | "mark_fake_profile">("soft_delete")
  const [actionLoading, setActionLoading] = useState(false)
  const [totalCount, setTotalCount] = useState(0)
  const [page, setPage] = useState(0)
  const [callerRole, setCallerRole] = useState<AdminRole | null>(null)
  /** Fourni par /api/admin/users : drapeau profile_deletion + schéma 093 + rôle initiateur. */
  const [profileDeletionEnabled, setProfileDeletionEnabled] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null)
  /** B2 : true seulement si /api/admin/users renvoie piiMasked (drapeau admin_pii_masking). */
  const [piiMasked, setPiiMasked] = useState(false)
  const pageSize = 20

  useEffect(() => {
    void loadCallerRole()
  }, [])

  useEffect(() => {
    fetchUsers()
  }, [filterType, filterStatus, page])

  const loadCallerRole = async () => {
    try {
      const res = await fetch("/api/auth/admin-status")
      const data = await res.json()
      if (data?.role && isAdminRole(data.role)) {
        setCallerRole(data.role)
      }
    } catch {
      /* ignore */
    }
  }

  const fetchUsers = async () => {
    setLoading(true)
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
        type: filterType,
        status: filterStatus,
      })
      const res = await fetch(`/api/admin/users?${params}`)
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.error || "Chargement impossible")
      setUsers(payload.users || [])
      setTotalCount(payload.total || 0)
      setProfileDeletionEnabled(payload.profileDeletion?.enabled === true)
      setPiiMasked(payload.piiMasked === true)
      if (payload.callerRole && isAdminRole(payload.callerRole)) {
        setCallerRole(payload.callerRole)
      }
    } catch (err) {
      console.error("[admin/users]", err)
    }
    setLoading(false)
  }

  const searchUsers = async () => {
    if (!searchQuery.trim()) {
      fetchUsers()
      return
    }

    setLoading(true)
    try {
      const params = new URLSearchParams({ q: searchQuery.trim() })
      const res = await fetch(`/api/admin/users?${params}`)
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.error || "Recherche impossible")
      setUsers(payload.users || [])
      setTotalCount(payload.total || payload.users?.length || 0)
      setPiiMasked(payload.piiMasked === true)
    } catch (err) {
      console.error("[admin/users search]", err)
    }
    setLoading(false)
  }

  const handleSuspendUser = async () => {
    if (!selectedUser) return
    setActionLoading(true)

    const res = await fetch(`/api/admin/users/${selectedUser.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "suspend", reason: suspendReason }),
    })

    if (res.ok) {
      setUsers(users.map(u =>
        u.id === selectedUser.id
          ? { ...u, is_suspended: true, suspended_reason: suspendReason }
          : u
      ))
      setSuspendDialogOpen(false)
      setSuspendReason("")
      setSelectedUser(null)
    }
    setActionLoading(false)
  }

  const handleUnsuspendUser = async (user: User) => {
    setActionLoading(true)

    // Profil supprimé logiquement : « restore_profile » (lève suppression, suspension et ban).
    const restoring = !!user.deleted_at
    const res = restoring
      ? await fetch(`/api/admin/users/${user.id}/deletion`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "restore_profile" }),
        })
      : await fetch(`/api/admin/users/${user.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "unsuspend" }),
        })

    if (res.ok) {
      setUsers(users.map(u =>
        u.id === user.id
          ? { ...u, is_suspended: false, suspended_reason: undefined, deleted_at: null, moderation_flag: restoring ? null : u.moderation_flag }
          : u
      ))
    }
    setActionLoading(false)
  }

  const handleVerifyUser = async (user: User) => {
    setActionLoading(true)

    const res = await fetch(`/api/admin/users/${user.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "verify" }),
    })

    if (res.ok) {
      setUsers(users.map(u =>
        u.id === user.id ? { ...u, is_verified: true } : u
      ))
    }
    setActionLoading(false)
  }

  const handleGrantSupport = async (user: User) => {
    setActionLoading(true)
    const res = await fetch(`/api/admin/users/${user.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "grant_support" }),
    })
    if (res.ok) {
      setUsers(users.map((u) =>
        u.id === user.id ? { ...u, admin_role: "support" } : u,
      ))
    }
    setActionLoading(false)
  }

  const handleGrantAdmin = async (user: User) => {
    setActionLoading(true)
    const res = await fetch(`/api/admin/users/${user.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "grant_admin" }),
    })
    if (res.ok) {
      setUsers(users.map((u) =>
        u.id === user.id ? { ...u, admin_role: "admin" } : u,
      ))
    }
    setActionLoading(false)
  }

  const handleRevokeAdmin = async (user: User) => {
    setActionLoading(true)
    const res = await fetch(`/api/admin/users/${user.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "revoke_admin" }),
    })
    if (res.ok) {
      setUsers(users.map((u) =>
        u.id === user.id ? { ...u, admin_role: null } : u,
      ))
    }
    setActionLoading(false)
  }

  const formatDate = (date: string) => {
    return new Date(date).toLocaleDateString("fr-FR", {
      day: "numeric",
      month: "short",
      year: "numeric",
    })
  }

  const getUserTypeBadge = (type: string) => {
    const typeConfig: Record<string, { label: string; variant: "default" | "secondary" | "outline" }> = {
      producteur: { label: "Producteur", variant: "default" },
      acheteur: { label: "Acheteur", variant: "outline" },
      cooperative: { label: "Coopérative", variant: "default" },
    }
    const config = typeConfig[type] || { label: type, variant: "outline" as const }
    return <Badge variant={config.variant}>{config.label}</Badge>
  }


  // Inerte tant que le drapeau profile_deletion est éteint ou que 093 n'est pas appliquée.
  const canDeleteProfiles =
    profileDeletionEnabled && callerRole !== null && canInitiateProfileDeletion(callerRole)

  const handleDeleteProfile = async () => {
    if (!selectedUser || !deleteReason) return
    const built = buildDeletionRequestBody(deleteMode, deleteReason, { channel: traceChannel, receivedAt: traceReceivedAt, ref: traceRef })
    if (!built.ok) {
      setDeleteError(built.error)
      return
    }
    setActionLoading(true)
    setDeleteError(null)
    try {
      const res = await fetch(`/api/admin/users/${selectedUser.id}/deletion`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(built.body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setDeleteError(data.error || "Action impossible")
        setActionLoading(false)
        return
      }
      if (deleteMode === "request_hard_delete") {
        setDeleteNotice(data.message || "Demande de purge envoyée.")
        setDeleteDialogOpen(false)
        setDeleteReason("")
        setActionLoading(false)
        return
      }
      setDeleteNotice(data.message || null)
      setUsers((prev) =>
        prev.map((u) =>
          u.id === selectedUser.id
            ? {
                ...u,
                is_suspended: deleteMode === "soft_delete" ? true : u.is_suspended,
                deleted_at: deleteMode === "soft_delete" ? new Date().toISOString() : u.deleted_at,
                moderation_flag: "fake_profile",
                deletion_reason: deleteReason,
              }
            : u,
        ),
      )
      setDeleteDialogOpen(false)
      setDeleteReason("")
    } catch (err) {
      console.error("[admin/users delete]", err)
      setDeleteError("Connexion impossible. Réessayez.")
    }
    setActionLoading(false)
  }

  const getAdminRoleBadge = (role: AdminRole | null | undefined) => {
    if (!role) return null
    return (
      <Badge variant="outline" className="border-[#2F7D32] text-[#2F7D32]">
        <Shield className="h-3 w-3 mr-1" />
        {ADMIN_ROLE_LABELS[role]}
      </Badge>
    )
  }

  const canManageRoles = callerRole ? isSuperAdmin(callerRole) : false

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold">Utilisateurs</h1>
          <p className="text-muted-foreground">{totalCount} utilisateurs inscrits</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" asChild className="bg-transparent">
            <a href="/api/admin/export?entity=users" download>
              <Download className="h-4 w-4 mr-2" />
              Export CSV
            </a>
          </Button>
          <Button variant="outline" onClick={fetchUsers} className="bg-transparent">
            <RefreshCw className="h-4 w-4 mr-2" />
            Actualiser
          </Button>
        </div>
      </div>

      {deleteNotice ? (
        <div className="rounded-md border border-[#2F7D32]/30 bg-[#2F7D32]/5 p-3 text-sm" role="status">
          {deleteNotice}
        </div>
      ) : null}

      <Card>
        <CardHeader>
          <div className="flex flex-col md:flex-row gap-4">
            <div className="flex-1 flex gap-2">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Rechercher par nom, email ou téléphone..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && searchUsers()}
                  className="pl-9"
                />
              </div>
              <Button onClick={searchUsers}>Rechercher</Button>
            </div>
            <div className="flex gap-2">
              <Select value={filterType} onValueChange={setFilterType}>
                <SelectTrigger className="w-[140px]">
                  <SelectValue placeholder="Type" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Tous les types</SelectItem>
                  <SelectItem value="producteur">Producteur</SelectItem>
                  <SelectItem value="acheteur">Acheteur</SelectItem>
                  <SelectItem value="cooperative">Coopérative</SelectItem>
                </SelectContent>
              </Select>
              <Select value={filterStatus} onValueChange={setFilterStatus}>
                <SelectTrigger className="w-[140px]">
                  <SelectValue placeholder="Statut" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Tous</SelectItem>
                  <SelectItem value="verified">Vérifiés</SelectItem>
                  <SelectItem value="unverified">Non vérifiés</SelectItem>
                  <SelectItem value="suspended">Suspendus</SelectItem>
                  {profileDeletionEnabled ? <SelectItem value="fake">Faux profils</SelectItem> : null}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <RefreshCw className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : users.length === 0 ? (
            <div className="text-center py-12">
              <p className="text-muted-foreground">Aucun utilisateur trouvé</p>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Utilisateur</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>Localisation</TableHead>
                      <TableHead>Statut</TableHead>
                      <TableHead>Inscription</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {users.map((user) => (
                      <TableRow key={user.id} className={user.is_suspended ? "opacity-60" : ""}>
                        <TableCell>
                          <div className="flex items-center gap-3">
                            <Avatar className="h-9 w-9">
                              <AvatarImage src={user.avatar_url || "/placeholder.svg"} />
                              <AvatarFallback>{user.full_name?.charAt(0) || "?"}</AvatarFallback>
                            </Avatar>
                            <div>
                              <p className="font-medium">{user.full_name || "Sans nom"}</p>
                              <p className="text-sm text-muted-foreground">
                                <PiiValue value={user.email} masked={piiMasked} targetType="profile" targetId={user.id} field="email" />
                              </p>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell>{getUserTypeBadge(user.user_type || "user")}</TableCell>
                        <TableCell>
                          <span className="text-sm">
                            {user.city && user.country ? `${user.city}, ${user.country}` : user.country || "-"}
                          </span>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            {user.deleted_at && (
                              <Badge variant="destructive">Supprimé</Badge>
                            )}
                            {user.moderation_flag === "fake_profile" && !user.deleted_at && (
                              <Badge variant="destructive">Faux profil</Badge>
                            )}
                            {user.is_suspended && !user.deleted_at && (
                              <Badge variant="destructive">Suspendu</Badge>
                            )}
                            {user.is_verified && (
                              <Badge variant="outline" className="border-green-500 text-green-600">
                                <CheckCircle className="h-3 w-3 mr-1" />
                                Vérifié
                              </Badge>
                            )}
                            {!user.is_verified && !user.is_suspended && (
                              <Badge variant="secondary">Non vérifié</Badge>
                            )}
                            {getAdminRoleBadge(user.admin_role)}
                          </div>
                        </TableCell>
                        <TableCell>{formatDate(user.created_at)}</TableCell>
                        <TableCell className="text-right">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon">
                                <MoreHorizontal className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuLabel>Actions</DropdownMenuLabel>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onClick={() => {
                                  window.open(`/profil/${user.id}`, "_blank", "noopener,noreferrer")
                                }}
                              >
                                <Eye className="h-4 w-4 mr-2" />
                                Voir le profil
                              </DropdownMenuItem>
                              {!user.is_verified && (
                                <DropdownMenuItem onClick={() => handleVerifyUser(user)}>
                                  <CheckCircle className="h-4 w-4 mr-2" />
                                  Vérifier
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuSeparator />
                              {user.is_suspended ? (
                                <DropdownMenuItem onClick={() => handleUnsuspendUser(user)}>
                                  <CheckCircle className="h-4 w-4 mr-2" />
                                  Réactiver
                                </DropdownMenuItem>
                              ) : (
                                <DropdownMenuItem 
                                  onClick={() => {
                                    setSelectedUser(user)
                                    setSuspendDialogOpen(true)
                                  }}
                                  className="text-destructive"
                                >
                                  <Ban className="h-4 w-4 mr-2" />
                                  Suspendre
                                </DropdownMenuItem>
                              )}
                              {canDeleteProfiles && !user.deleted_at && (
                                <>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    onClick={() => {
                                      setSelectedUser(user)
                                      setDeleteMode("mark_fake_profile")
                                      setDeleteReason("")
                                      setDeleteDialogOpen(true)
                                    }}
                                  >
                                    <Trash2 className="h-4 w-4 mr-2" />
                                    Marquer comme faux profil
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    className="text-destructive"
                                    onClick={() => {
                                      setSelectedUser(user)
                                      setDeleteMode("soft_delete")
                                      setDeleteReason("")
                                      setDeleteDialogOpen(true)
                                    }}
                                  >
                                    <Trash2 className="h-4 w-4 mr-2" />
                                    Supprimer (retrait immédiat)
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    className="text-destructive"
                                    onClick={() => {
                                      setSelectedUser(user)
                                      setDeleteMode("request_hard_delete")
                                      setDeleteReason("")
                                      setDeleteError(null)
                                      setDeleteDialogOpen(true)
                                    }}
                                  >
                                    <Trash2 className="h-4 w-4 mr-2" />
                                    Demander la purge
                                  </DropdownMenuItem>
                                </>
                              )}
                              {canManageRoles && user.admin_role !== "super_admin" && (
                                <>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuLabel>Accès back-office</DropdownMenuLabel>
                                  {!user.admin_role && (
                                    <>
                                      <DropdownMenuItem onClick={() => handleGrantSupport(user)}>
                                        <UserPlus className="h-4 w-4 mr-2" />
                                        Donner accès Support
                                      </DropdownMenuItem>
                                      <DropdownMenuItem onClick={() => handleGrantAdmin(user)}>
                                        <Shield className="h-4 w-4 mr-2" />
                                        Donner accès Admin
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                  {user.admin_role === "support" && (
                                    <>
                                      <DropdownMenuItem onClick={() => handleGrantAdmin(user)}>
                                        <Shield className="h-4 w-4 mr-2" />
                                        Promouvoir Admin
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        onClick={() => handleRevokeAdmin(user)}
                                        className="text-destructive"
                                      >
                                        <UserX className="h-4 w-4 mr-2" />
                                        Révoquer
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                  {user.admin_role === "admin" && (
                                    <DropdownMenuItem
                                      onClick={() => handleRevokeAdmin(user)}
                                      className="text-destructive"
                                    >
                                      <UserX className="h-4 w-4 mr-2" />
                                      Révoquer
                                    </DropdownMenuItem>
                                  )}
                                </>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {/* Pagination */}
              <div className="flex items-center justify-between mt-4">
                <p className="text-sm text-muted-foreground">
                  Affichage de {page * pageSize + 1} à {Math.min((page + 1) * pageSize, totalCount)} sur {totalCount}
                </p>
                <div className="flex gap-2">
                  <Button 
                    variant="outline" 
                    size="sm"
                    onClick={() => setPage(page - 1)}
                    disabled={page === 0}
                    className="bg-transparent"
                  >
                    Précédent
                  </Button>
                  <Button 
                    variant="outline" 
                    size="sm"
                    onClick={() => setPage(page + 1)}
                    disabled={(page + 1) * pageSize >= totalCount}
                    className="bg-transparent"
                  >
                    Suivant
                  </Button>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Suspend Dialog */}
      <Dialog open={suspendDialogOpen} onOpenChange={setSuspendDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Suspendre l'utilisateur</DialogTitle>
            <DialogDescription>
              Cette action empêchera l{"'"}utilisateur d{"'"}accéder à son compte.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="flex items-center gap-4">
              <Avatar>
                <AvatarImage src={selectedUser?.avatar_url || "/placeholder.svg"} />
                <AvatarFallback>{selectedUser?.full_name?.charAt(0)}</AvatarFallback>
              </Avatar>
              <div>
                <p className="font-medium">{selectedUser?.full_name}</p>
                <p className="text-sm text-muted-foreground">{selectedUser?.email}</p>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="reason">Raison de la suspension</Label>
              <Textarea
                id="reason"
                placeholder="Décrivez la raison de cette suspension..."
                value={suspendReason}
                onChange={(e) => setSuspendReason(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSuspendDialogOpen(false)} className="bg-transparent">
              Annuler
            </Button>
            <Button 
              variant="destructive" 
              onClick={handleSuspendUser}
              disabled={actionLoading || !suspendReason.trim()}
            >
              {actionLoading ? "Suspension..." : "Suspendre"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {deleteMode === "mark_fake_profile"
                ? "Marquer comme faux profil"
                : deleteMode === "request_hard_delete"
                  ? "Demander la purge du compte"
                  : "Supprimer le profil"}
            </DialogTitle>
            <DialogDescription>
              {deleteMode === "request_hard_delete"
                ? "Le profil est retiré immédiatement (connexion bloquée, annonces retirées). La purge supprime ensuite le compte après un délai de grâce (30 jours, 14 si demandée par l'utilisateur), sans litige, commande en cours ni gel, et seulement sans écriture comptable. Elle doit être validée par un second administrateur (super admin ou responsable financier)."
                : "Suppression logique : connexion bloquée et annonces retirées, aucune donnée effacée pendant le délai de grâce ; les écritures comptables sont conservées. Choisissez un motif (code neutre : n'écrivez aucune donnée personnelle)."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <p className="text-sm font-medium">{selectedUser?.full_name}</p>
            <div className="space-y-2">
              <Label htmlFor="delete-reason">Motif (obligatoire)</Label>
              <select
                id="delete-reason"
                className="w-full rounded-md border bg-background p-2 text-sm"
                value={deleteReason}
                onChange={(e) => setDeleteReason(e.target.value)}
              >
                <option value="">Choisir un motif…</option>
                {DELETION_REASON_CODES.map((code) => (
                  <option key={code} value={code}>
                    {DELETION_REASON_LABELS[code]}
                  </option>
                ))}
              </select>
            </div>
            {deleteReason === "user_request" && deleteMode !== "mark_fake_profile" ? (
              <div className="space-y-2 rounded-md border p-3">
                <p className="text-xs text-muted-foreground">
                  Demande de l&apos;utilisateur : canal, date et référence de vérification d&apos;identité obligatoires (traçabilité). Aucune donnée personnelle dans la référence.
                </p>
                <Label htmlFor="trace-channel">Canal de la demande</Label>
                <select
                  id="trace-channel"
                  className="w-full rounded-md border bg-background p-2 text-sm"
                  value={traceChannel}
                  onChange={(e) => setTraceChannel(e.target.value)}
                >
                  <option value="">Choisir un canal…</option>
                  {USER_REQUEST_CHANNELS.map((c) => (
                    <option key={c} value={c}>
                      {USER_REQUEST_CHANNEL_LABELS[c]}
                    </option>
                  ))}
                </select>
                <Label htmlFor="trace-date">Date de réception</Label>
                <Input id="trace-date" type="datetime-local" value={traceReceivedAt} onChange={(e) => setTraceReceivedAt(e.target.value)} />
                <Label htmlFor="trace-ref">Référence de vérification d&apos;identité</Label>
                <Input id="trace-ref" value={traceRef} maxLength={64} onChange={(e) => setTraceRef(e.target.value)} placeholder="Ex. VERIF-2026-001" />
              </div>
            ) : null}
            {deleteError ? (
              <p className="text-sm text-destructive" role="alert">
                {deleteError}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteDialogOpen(false)} className="bg-transparent">
              Annuler
            </Button>
            <Button
              variant="destructive"
              onClick={handleDeleteProfile}
              disabled={
                actionLoading ||
                !deleteReason ||
                (deleteReason === "user_request" &&
                  deleteMode !== "mark_fake_profile" &&
                  !buildDeletionRequestBody(deleteMode, deleteReason, { channel: traceChannel, receivedAt: traceReceivedAt, ref: traceRef }).ok)
              }
            >
              {actionLoading ? "Traitement…" : "Confirmer"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  )
}
